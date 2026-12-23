/**
 * Argos v2 Phase 3 E2E-only deterministic TypeScript replay probe.
 *
 * One authoritative `argos.v2.replay.effects` document (keyed by runId) holds the frozen artifact
 * bytes, the canonical operation history and the terminal outcome. Pi-durable owns the root task
 * and every operation's child task, child waits (`status: "waiting"` + `policy: "allSettled"`) and
 * wakeups. At every durable wait the evaluator is discarded and recreated from the frozen compiled
 * bytes inside the Phase 1 isolated helper (passed in as `evaluator`); the helper replays committed
 * history and reports the next frontier before the host commits any intent or creates any child.
 *
 * Self-contained by design: it imports no relative module so Node 26 can execute this file directly
 * (through a tiny temporary bootstrap that passes the Phase 1 evaluator runner in).
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { Models } from "@earendil-works/pi-ai/models";
import {
  Harness,
  createRegistry,
  defineDocFamily,
  defineExtension,
  defineTask,
  type NextTaskState,
  type TaskId,
  type TaskOutcome,
  type TaskRecord,
  type TaskRuntime,
  type Tx,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

// ------------------------------------------------------------------ constants and public types

export const EFFECTS_DOC_KIND = "argos.v2.replay.effects";
export const ROOT_TASK_NAME = "argos.v2.replay.root";
export const CHILD_TASK_NAME = "argos.v2.replay.child";
export const NONDETERMINISTIC_CODE = "nondeterministic_workflow";

export class ReplayProbeError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ReplayProbeError";
    this.code = code;
  }
}

export type ReplayArtifact = {
  compiled: string;
  sdkRuntime: string;
  input: JsonValue;
};

export type ReplayOutcomeSpec =
  | { kind: "success"; result: JsonValue }
  | { kind: "failure"; failure: { code: string; message: string } };

export interface ReplayScript {
  readonly outcomes: Readonly<Record<string, readonly ReplayOutcomeSpec[]>>;
  readonly settlementOrder?: readonly string[];
  readonly policy?: { readonly allowedRoles?: readonly string[] };
  readonly maxAttempts?: number;
}

export interface ReplayAdmitInput {
  readonly runId: string;
  readonly requestId: string;
  readonly artifact: ReplayArtifact;
  readonly script: ReplayScript;
  readonly seedHistory?: readonly ReplayHistoryEntry[];
}

export interface ReplayEvalRequest {
  readonly compiled: string;
  readonly sdkRuntime: string;
  readonly input: JsonValue;
  readonly scripted: JsonValue;
}

export interface ReplayEvalResult {
  readonly ok: boolean;
  readonly value?: unknown;
  readonly error?: { readonly code: string; readonly message: string };
}

export type ReplayEvaluator = (request: ReplayEvalRequest) => Promise<ReplayEvalResult>;

export type ReplayFailure = {
  code: string;
  message: string;
  reason: string | null;
};

export type ReplayAttemptFailure = {
  attempt: number;
  failure: { code: string; message: string };
  launchId: string;
};

export type ReplayHistoryEntry = {
  key: string;
  branchPath: string;
  ordinal: number;
  kind: string;
  schemaCanonical: string | null;
  schemaDigest: string | null;
  argCanonical: string;
  argDigest: string;
  branchCount: number | null;
  concurrency: number | null;
  status: "pending" | "settled" | "failed";
  attempt: number;
  attempts: number;
  childTaskId: string | null;
  launchIds: string[];
  result: JsonValue | null;
  failure: { code: string; message: string } | null;
  attemptFailures: ReplayAttemptFailure[];
};

export type ReplayTerminalState = {
  kind: "completed" | "failed";
  result: JsonValue | null;
  failure: ReplayFailure | null;
};

export type ReplayEffectEvent = {
  cursor: number;
  type: string;
  key: string | null;
  detail: string | null;
};

export type ReplayReservations = {
  operations: number;
  workers: number;
  attempts: number;
  activeWorkers: number;
};

export type ReplayEffectsDoc = {
  runId: string;
  requestId: string;
  rootTaskId: string;
  status: "admitted" | "running" | "waiting" | "completed" | "failed" | "cancelled";
  cursor: number;
  events: ReplayEffectEvent[];
  artifact: ReplayArtifact;
  script: StoredScript;
  history: ReplayHistoryEntry[];
  reservations: ReplayReservations;
  terminal: ReplayTerminalState | null;
  fence: { cancelled: boolean; at: number | null };
};

type StoredScript = {
  outcomes: Record<string, ReplayOutcomeSpec[]>;
  settlementOrder: string[];
  policy: { allowedRoles: string[] | null };
  maxAttempts: number;
};

export interface ReplayTaskSummary {
  readonly id: string;
  readonly kind: string;
  readonly owner: string | null;
  readonly status: string;
  readonly outcomeStatus: string | null;
  readonly outcomeError: string | null;
}

export interface ReplayInspection {
  readonly totalTasks: number;
  readonly rootTasks: number;
  readonly childTasks: number;
  readonly liveTasks: number;
  readonly childTaskIds: readonly string[];
  readonly taskSummaries: readonly ReplayTaskSummary[];
}

export interface ReplayTerminalSummary {
  readonly rootTaskId: string;
  readonly outcomeStatus: string | null;
  readonly outcomeResult: unknown;
  readonly outcomeError: string | null;
  readonly terminal: ReplayTerminalState | null;
}

export interface ReplayLedgerRecord {
  readonly runId: string;
  readonly key: string;
  readonly attempt: number;
  readonly launchId: string;
}

export interface ReplayLedger {
  readonly launches: readonly ReplayLedgerRecord[];
  readonly completions: readonly ReplayLedgerRecord[];
}

export interface ReplayHostHooks {
  beforeAdmissionCommit?(): Promise<void> | void;
  afterAdmissionCommit?(): Promise<void> | void;
  afterEvaluate?(info: {
    readonly runId: string;
    readonly kind: string;
    readonly commandCount: number;
    readonly pendingCount: number;
    readonly reason: string | null;
  }): Promise<void> | void;
  beforeDispatchCommit?(): Promise<void> | void;
  afterDispatchCommit?(): Promise<void> | void;
  beforeSettlementCommit?(): Promise<void> | void;
  afterSettlementCommit?(): Promise<void> | void;
  beforeChildLaunch?(input: ChildInput): Promise<void> | void;
  beforeChildCommit?(input: ChildInput): Promise<void> | void;
  afterChildCommit?(input: ChildInput): Promise<void> | void;
}

// ------------------------------------------------------------------ canonicalization and digests

function canonicalize(value: unknown): string {
  if (value === null) return "null";
  const kind = typeof value;
  if (kind === "string") return JSON.stringify(value);
  if (kind === "number") {
    if (!Number.isFinite(value as number)) throw new Error("non_finite_number");
    return JSON.stringify(value);
  }
  if (kind === "boolean") return value === true ? "true" : "false";
  if (kind === "object") {
    if (Array.isArray(value)) return `[${value.map((entry) => canonicalize(entry)).join(",")}]`;
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys
      .map((key) => {
        const entry = record[key];
        if (entry === undefined || typeof entry === "function") throw new Error("non_json_value");
        return `${JSON.stringify(key)}:${canonicalize(entry)}`;
      })
      .join(",")}}`;
  }
  throw new Error("non_json_value");
}

export function canonicalDigest(value: unknown): string {
  return createHash("sha256").update(canonicalize(value)).digest("hex");
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, field: string, maxBytes = 1024 * 1024): string {
  const value = record[field];
  if (typeof value !== "string" || value.length === 0 || Buffer.byteLength(value, "utf8") > maxBytes) {
    throw new Error(`invalid ${field}`);
  }
  return value;
}

function makeEmptyDoc(runId: string, requestId: string, rootTaskId: string): ReplayEffectsDoc {
  return {
    runId,
    requestId,
    rootTaskId,
    status: "admitted",
    cursor: 0,
    events: [],
    artifact: { compiled: "", sdkRuntime: "", input: null },
    script: { outcomes: {}, settlementOrder: [], policy: { allowedRoles: null }, maxAttempts: 2 },
    history: [],
    reservations: { operations: 0, workers: 0, attempts: 0, activeWorkers: 0 },
    terminal: null,
    fence: { cancelled: false, at: null },
  };
}

function emptyDocSeed(runId: string): ReplayEffectsDoc {
  return makeEmptyDoc(runId, "", "");
}

export const EffectsDocFamily = defineDocFamily<ReplayEffectsDoc, ReplayEffectsDoc>({
  kind: EFFECTS_DOC_KIND,
  version: 1,
  family: true,
  scope: "session",
  initial: (seed) => cloneJson(seed),
  checkpointWhen: () => true,
});

// ------------------------------------------------------------------ ledger (independent launch count)

export function replayLedgerPath(home: string): string {
  return join(home, "launches.json");
}

function emptyLedger(): { launches: ReplayLedgerRecord[]; completions: ReplayLedgerRecord[] } {
  return { launches: [], completions: [] };
}

function readLedgerFile(home: string): { launches: ReplayLedgerRecord[]; completions: ReplayLedgerRecord[] } {
  const path = replayLedgerPath(home);
  if (!existsSync(path)) return emptyLedger();
  const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<{
    launches: ReplayLedgerRecord[];
    completions: ReplayLedgerRecord[];
  }>;
  return {
    launches: Array.isArray(raw.launches) ? raw.launches.slice() : [],
    completions: Array.isArray(raw.completions) ? raw.completions.slice() : [],
  };
}

function writeLedgerFile(home: string, ledger: { launches: ReplayLedgerRecord[]; completions: ReplayLedgerRecord[] }): void {
  const path = replayLedgerPath(home);
  const temp = `${path}.tmp-${String(process.pid)}`;
  writeFileSync(temp, `${JSON.stringify(ledger)}\n`, { mode: 0o600 });
  renameSync(temp, path);
}

export function readReplayLedger(home: string): ReplayLedger {
  const ledger = readLedgerFile(home);
  return {
    launches: ledger.launches.map((entry) => ({ ...entry })),
    completions: ledger.completions.map((entry) => ({ ...entry })),
  };
}

function recordLedgerLaunch(home: string, record: ReplayLedgerRecord): void {
  const ledger = readLedgerFile(home);
  if (!ledger.launches.some((entry) => entry.launchId === record.launchId)) {
    ledger.launches.push({ ...record });
    writeLedgerFile(home, ledger);
  }
}

function recordLedgerCompletion(home: string, record: ReplayLedgerRecord): void {
  const ledger = readLedgerFile(home);
  if (!ledger.completions.some((entry) => entry.launchId === record.launchId)) {
    ledger.completions.push({ ...record });
    writeLedgerFile(home, ledger);
  }
}

// ------------------------------------------------------------------ task inputs and checkpoints

interface RootInput {
  readonly runId: string;
}

interface ChildInput {
  readonly runId: string;
  readonly key: string;
  readonly branchPath: string;
  readonly ordinal: number;
  readonly kind: string;
  readonly attempt: number;
  readonly launchId: string;
  readonly outcome: ReplayOutcomeSpec;
}

type RootCheckpoint =
  | { readonly phase: "evaluate"; readonly step: number }
  | { readonly phase: "settle"; readonly step: number };

// ------------------------------------------------------------------ outcome parsing / frontier validation

interface NormalizedCommand {
  readonly key: string;
  readonly branchPath: string;
  readonly ordinal: number;
  readonly kind: "agent" | "gate" | "parallel";
  readonly args: JsonValue;
  readonly schema: JsonValue | null;
  readonly argCanonical: string;
  readonly argDigest: string;
  readonly schemaCanonical: string | null;
  readonly schemaDigest: string | null;
  readonly branchCount: number | null;
  readonly concurrency: number | null;
}

type NormalizedOutcome =
  | { readonly kind: "fatal"; readonly code: string; readonly reason: string | null; readonly message: string }
  | { readonly kind: "complete"; readonly result: JsonValue; readonly consumed: readonly string[] }
  | { readonly kind: "operation_failure"; readonly failure: { readonly code: string; readonly message: string }; readonly consumed: readonly string[] }
  | {
      readonly kind: "blocked";
      readonly commands: readonly NormalizedCommand[];
      readonly pendingKeys: readonly string[];
      readonly consumed: readonly string[];
    };

type FrontierResult =
  | { readonly ok: true; readonly outcome: NormalizedOutcome }
  | { readonly ok: false; readonly failure: ReplayFailure };

const BRANCH_PATH_PATTERN = /^(?:\d+\.\d+)(?:\/\d+\.\d+)*$/u;

function validateSchema(value: unknown): JsonValue {
  if (!isRecord(value)) throw new Error("schema must be an object");
  const kind = value["kind"];
  if (kind === "string" || kind === "number" || kind === "boolean") {
    const keys = Object.keys(value);
    if (keys.length !== 1) throw new Error("schema has extra fields");
    return { kind };
  }
  if (kind === "array") {
    const item = validateSchema(value["item"]);
    const rawMax = value["max"];
    if (rawMax !== null) {
      if (typeof rawMax !== "number" || !Number.isFinite(rawMax) || rawMax < 0 || Math.floor(rawMax) !== rawMax) {
        throw new Error("invalid array max");
      }
    }
    return { kind: "array", item, max: rawMax as number | null };
  }
  if (kind === "object") {
    const shape = value["shape"];
    if (!isRecord(shape)) throw new Error("invalid object shape");
    const out: Record<string, JsonValue> = {};
    for (const key of Object.keys(shape).sort()) out[key] = validateSchema(shape[key]);
    return { kind: "object", shape: out };
  }
  throw new Error("unknown schema kind");
}

function normalizeCommand(runId: string, raw: unknown, historyByKey: Map<string, ReplayHistoryEntry>): NormalizedCommand {
  if (!isRecord(raw)) throw new Error("command must be an object");
  const key = stringField(raw, "key", 2048);
  const branchPath = raw["branchPath"];
  if (typeof branchPath !== "string") throw new Error("branchPath must be a string");
  if (branchPath !== "" && !BRANCH_PATH_PATTERN.test(branchPath)) throw new Error("invalid branchPath");
  const ordinal = raw["ordinal"];
  if (typeof ordinal !== "number" || !Number.isInteger(ordinal) || ordinal < 0) throw new Error("invalid ordinal");
  const expectedKey = `${runId}:${branchPath}:${String(ordinal)}`;
  if (key !== expectedKey) throw new Error("command key does not match identity");
  const kind = raw["kind"];
  if (kind !== "agent" && kind !== "gate" && kind !== "parallel") throw new Error("unknown command kind");
  const rawArgs = raw["args"];
  if (!isRecord(rawArgs)) throw new Error("command args must be an object");
  let args: JsonValue;
  let schema: JsonValue | null = null;
  let branchCount: number | null = null;
  let concurrency: number | null = null;
  if (kind === "agent") {
    const argKeys = Object.keys(rawArgs).sort();
    if (argKeys.length !== 2 || argKeys[0] !== "prompt" || argKeys[1] !== "role") throw new Error("agent args shape");
    if (typeof rawArgs["role"] !== "string" || rawArgs["role"].length === 0) throw new Error("invalid role");
    if (typeof rawArgs["prompt"] !== "string") throw new Error("invalid prompt");
    args = { role: rawArgs["role"], prompt: rawArgs["prompt"] };
    schema = validateSchema(raw["schema"]);
  } else if (kind === "gate") {
    const argKeys = Object.keys(rawArgs).sort();
    if (argKeys.length !== 2 || argKeys[0] !== "choices" || argKeys[1] !== "question") throw new Error("gate args shape");
    if (typeof rawArgs["question"] !== "string" || rawArgs["question"].length === 0) throw new Error("invalid question");
    const choices = rawArgs["choices"];
    if (!Array.isArray(choices) || choices.length === 0 || choices.some((entry) => typeof entry !== "string" || entry.length === 0)) {
      throw new Error("invalid choices");
    }
    if (raw["schema"] !== null) throw new Error("gate has no schema");
    args = { question: rawArgs["question"], choices: choices.slice() as string[] };
  } else {
    const argKeys = Object.keys(rawArgs).sort();
    if (argKeys.length !== 2 || argKeys[0] !== "concurrency" || argKeys[1] !== "items") throw new Error("parallel args shape");
    const items = rawArgs["items"];
    if (!Array.isArray(items) || items.length > 12) throw new Error("invalid parallel items");
    const concurrencyValue = rawArgs["concurrency"];
    if (typeof concurrencyValue !== "number" || !Number.isInteger(concurrencyValue) || concurrencyValue < 0) {
      throw new Error("invalid concurrency");
    }
    if (items.length === 0 && concurrencyValue !== 0) throw new Error("empty parallel concurrency");
    if (items.length > 0 && (concurrencyValue < 1 || concurrencyValue > items.length)) throw new Error("invalid concurrency");
    if (raw["schema"] !== null) throw new Error("parallel has no schema");
    args = { items: items as JsonValue, concurrency: concurrencyValue };
    branchCount = items.length;
    concurrency = concurrencyValue;
  }
  const argCanonical = canonicalize(args);
  const schemaCanonical = schema === null ? null : canonicalize(schema);
  const argDigest = canonicalDigest(args);
  const schemaDigest = schema === null ? null : canonicalDigest(schema);
  if (raw["argCanonical"] !== argCanonical) throw new Error("argument canonical mismatch");
  if ((raw["schemaCanonical"] ?? null) !== schemaCanonical) throw new Error("schema canonical mismatch");
  if (kind === "parallel") {
    if (raw["branchCount"] !== branchCount) throw new Error("branchCount mismatch");
    if (raw["concurrency"] !== concurrency) throw new Error("concurrency mismatch");
  } else if (raw["branchCount"] !== null || raw["concurrency"] !== null) {
    throw new Error("non-parallel command has parallel fields");
  }
  if (historyByKey.has(key)) throw new Error("command already exists in history");
  if (branchPath !== "") {
    const segments = branchPath.split("/");
    let parentPath = "";
    for (const segment of segments) {
      const match = /^(\d+)\.(\d+)$/u.exec(segment);
      if (match === null) throw new Error("invalid branch segment");
      const parentOrdinal = Number(match[1]);
      const index = Number(match[2]);
      const containerKey = `${runId}:${parentPath}:${String(parentOrdinal)}`;
      const container = historyByKey.get(containerKey);
      if (container === undefined || container.kind !== "parallel" || container.branchCount === null) {
        throw new Error("missing historical branch");
      }
      if (index < 0 || index >= container.branchCount) throw new Error("branch index outside historical branch count");
      parentPath = parentPath === "" ? segment : `${parentPath}/${segment}`;
    }
  }
  return {
    key,
    branchPath,
    ordinal,
    kind,
    args: cloneJson(args),
    schema: schema === null ? null : cloneJson(schema),
    argCanonical,
    argDigest,
    schemaCanonical,
    schemaDigest,
    branchCount,
    concurrency,
  };
}

function validateStringArray(value: unknown, field: string, maxLength: number): readonly string[] {
  if (!Array.isArray(value) || value.length > maxLength) throw new Error(`invalid ${field}`);
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "string" || entry.length === 0 || seen.has(entry)) throw new Error(`invalid ${field} entry`);
    seen.add(entry);
  }
  return value.slice() as string[];
}

function validateConsumed(consumed: readonly string[], historyByKey: Map<string, ReplayHistoryEntry>): void {
  for (const key of consumed) {
    if (!historyByKey.has(key)) throw new Error(`consumed unknown history ${key}`);
  }
}

function validateAllHistoryConsumed(consumed: readonly string[], historyByKey: Map<string, ReplayHistoryEntry>): string | null {
  const consumedSet = new Set(consumed);
  for (const key of historyByKey.keys()) {
    if (!consumedSet.has(key)) return key;
  }
  return null;
}

function parseNormalizedOutcome(
  runId: string,
  historyByKey: Map<string, ReplayHistoryEntry>,
  raw: unknown,
): FrontierResult {
  if (!isRecord(raw)) {
    return { ok: false, failure: { code: "evaluation_failed", message: "evaluator returned no outcome object", reason: null } };
  }
  const kind = raw["kind"];
  if (kind === "fatal") {
    const code = typeof raw["code"] === "string" && raw["code"].length > 0 ? raw["code"] : "evaluation_failed";
    const reason = typeof raw["reason"] === "string" ? raw["reason"] : null;
    const message = typeof raw["message"] === "string" ? raw["message"].slice(0, 1000) : code;
    return { ok: true, outcome: { kind: "fatal", code, reason, message } };
  }
  try {
    const consumed = validateStringArray(raw["consumed"], "consumed", 256);
    validateConsumed(consumed, historyByKey);
    if (kind === "complete") {
      canonicalize(raw["result"]);
      const uncovered = validateAllHistoryConsumed(consumed, historyByKey);
      if (uncovered !== null) {
        return {
          ok: true,
          outcome: { kind: "fatal", code: NONDETERMINISTIC_CODE, reason: "return", message: `workflow returned with unconsumed history: ${uncovered}` },
        };
      }
      return { ok: true, outcome: { kind: "complete", result: cloneJson(raw["result"] as JsonValue), consumed } };
    }
    if (kind === "operation_failure") {
      const rawFailure = raw["failure"];
      if (!isRecord(rawFailure) || typeof rawFailure["code"] !== "string" || rawFailure["code"].length === 0 || typeof rawFailure["message"] !== "string") {
        throw new Error("invalid failure");
      }
      const uncovered = validateAllHistoryConsumed(consumed, historyByKey);
      if (uncovered !== null) {
        return {
          ok: true,
          outcome: { kind: "fatal", code: NONDETERMINISTIC_CODE, reason: "return", message: `workflow failed with unconsumed history: ${uncovered}` },
        };
      }
      return {
        ok: true,
        outcome: {
          kind: "operation_failure",
          failure: { code: rawFailure["code"], message: rawFailure["message"].slice(0, 500) },
          consumed,
        },
      };
    }
    if (kind === "blocked") {
      const pendingKeys = validateStringArray(raw["pendingKeys"], "pendingKeys", 256);
      for (const key of pendingKeys) {
        const entry = historyByKey.get(key);
        if (entry === undefined || entry.status !== "pending") throw new Error(`pending key is not pending: ${key}`);
      }
      const rawCommands = raw["commands"];
      if (!Array.isArray(rawCommands) || rawCommands.length > 64) throw new Error("invalid commands");
      const commands: NormalizedCommand[] = [];
      const commandKeys = new Set<string>();
      for (const commandRaw of rawCommands) {
        const command = normalizeCommand(runId, commandRaw, historyByKey);
        if (commandKeys.has(command.key)) throw new Error(`duplicate command ${command.key}`);
        commandKeys.add(command.key);
        commands.push(command);
      }
      return { ok: true, outcome: { kind: "blocked", commands, pendingKeys, consumed } };
    }
    throw new Error("unknown outcome kind");
  } catch (error) {
    const message = error instanceof Error ? error.message : "invalid outcome";
    return {
      ok: true,
      outcome: { kind: "fatal", code: NONDETERMINISTIC_CODE, reason: "invalid_command", message },
    };
  }
}

function historyMap(history: readonly ReplayHistoryEntry[]): Map<string, ReplayHistoryEntry> {
  const map = new Map<string, ReplayHistoryEntry>();
  for (const entry of history) map.set(entry.key, entry);
  return map;
}

function chooseWaitEntry(
  history: readonly ReplayHistoryEntry[],
  settlementOrder: readonly string[],
): ReplayHistoryEntry | null {
  const pending = history.filter((entry) => entry.status === "pending" && entry.childTaskId !== null);
  if (pending.length === 0) return null;
  for (const key of settlementOrder) {
    const found = pending.find((entry) => entry.key === key);
    if (found !== undefined) return found;
  }
  return pending[0] ?? null;
}

// ------------------------------------------------------------------ stub models

function createStubModels(): Models {
  const message = "argos v2 replay probe: no model access";
  const touched = (): never => {
    throw new Error(message);
  };
  return new Proxy(
    {},
    {
      get(_target, property) {
        if (typeof property === "symbol" || property === "then" || property === "toJSON") return undefined;
        if (property === "getAuth") return touched;
        throw new Error(message);
      },
      has: () => false,
    },
  ) as unknown as Models;
}

function normalizeScript(script: ReplayScript): StoredScript {
  const outcomes: Record<string, ReplayOutcomeSpec[]> = {};
  for (const [key, specs] of Object.entries(script.outcomes ?? {})) {
    if (!Array.isArray(specs) || specs.length === 0) throw new ReplayProbeError("invalid_request", `script outcome list for ${key} is empty`);
    outcomes[key] = specs.map((spec) => {
      if (spec.kind === "success") {
        canonicalize(spec.result);
        return { kind: "success" as const, result: cloneJson(spec.result) };
      }
      if (spec.kind === "failure") {
        if (typeof spec.failure.code !== "string" || typeof spec.failure.message !== "string") {
          throw new ReplayProbeError("invalid_request", "invalid scripted failure");
        }
        return { kind: "failure" as const, failure: { code: spec.failure.code, message: spec.failure.message } };
      }
      throw new ReplayProbeError("invalid_request", "invalid script outcome kind");
    });
  }
  const maxAttempts = script.maxAttempts ?? 2;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) throw new ReplayProbeError("invalid_request", "invalid maxAttempts");
  return {
    outcomes,
    settlementOrder: [...(script.settlementOrder ?? [])],
    policy: { allowedRoles: script.policy?.allowedRoles === undefined ? null : [...script.policy.allowedRoles] },
    maxAttempts,
  };
}

// ------------------------------------------------------------------ child and root task definitions

interface TaskOptions {
  readonly hooks: ReplayHostHooks;
  readonly evaluator: ReplayEvaluator;
  readonly home: string;
  readonly context: Context;
  childTask: ReturnType<typeof defineTask<ChildInput, { phase: "run" }, JsonValue>>;
}

function makeChildTask(options: TaskOptions) {
  return defineTask<ChildInput, { phase: "run" }, JsonValue>({
    name: CHILD_TASK_NAME,
    version: 1,
    initial: () => ({ phase: "run" }),
    phases: {
      run: async (task, runtime, context) => {
        const input = task.input;
        await options.hooks.beforeChildLaunch?.(input);
        recordLedgerLaunch(options.home, {
          runId: input.runId,
          key: input.key,
          attempt: input.attempt,
          launchId: input.launchId,
        });
        await options.hooks.beforeChildCommit?.(input);
        await runtime.commit(async () => {
          if (input.outcome.kind === "success") {
            return {
              status: "terminal" as const,
              outcome: { status: "completed" as const, result: cloneJson(input.outcome.result) },
            };
          }
          return {
            status: "terminal" as const,
            outcome: {
              status: "failed" as const,
              error: {
                message: input.outcome.failure.code,
                detail: { failure: { code: input.outcome.failure.code, message: input.outcome.failure.message } },
              },
            },
          };
        }, context);
        recordLedgerCompletion(options.home, {
          runId: input.runId,
          key: input.key,
          attempt: input.attempt,
          launchId: input.launchId,
        });
        await options.hooks.afterChildCommit?.(input);
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(
        () => ({ status: "terminal" as const, outcome: { status: "aborted" as const } }),
        context,
      );
    },
  });
}

function failureFromTaskOutcome(outcome: TaskOutcome<JsonValue>, key: string): { code: string; message: string } {
  if (outcome.status === "failed" || outcome.status === "faulted") {
    const detail = outcome.error.detail;
    if (isRecord(detail) && isRecord(detail["failure"]) && typeof detail["failure"]["code"] === "string" && typeof detail["failure"]["message"] === "string") {
      return { code: detail["failure"]["code"], message: detail["failure"]["message"] };
    }
    return { code: outcome.error.message, message: outcome.error.message };
  }
  return { code: `child_${outcome.status}`, message: `child ended ${outcome.status} for ${key}` };
}

function terminalFailureState(failure: ReplayFailure): NextTaskState<RootCheckpoint, JsonValue> {
  return {
    status: "terminal",
    outcome: {
      status: "failed",
      error: {
        message: failure.code,
        detail: { failure: { code: failure.code, message: failure.message, reason: failure.reason } },
      },
    },
  };
}

function rootTaskDefinition(options: TaskOptions) {
  return defineTask<RootInput, RootCheckpoint, JsonValue>({
    name: ROOT_TASK_NAME,
    version: 1,
    initial: () => ({ phase: "evaluate", step: 0 }),
    phases: {
      evaluate: async (task, runtime, context) => {
        const runId = task.input.runId;
        const step = task.state.checkpoint.step;
        const doc = await runtime.snapshot(EffectsDocFamily, runId, context);
        if (doc === undefined) throw new ReplayProbeError("run_unknown", `no effect document for run ${runId}`);
        const evalResult = await options.evaluator({
          compiled: doc.artifact.compiled,
          sdkRuntime: doc.artifact.sdkRuntime,
          input: cloneJson(doc.artifact.input),
          scripted: {
            replay: {
              runId,
              history: cloneJson(doc.history),
              policy: cloneJson(doc.script.policy),
            },
          } as unknown as JsonValue,
        });
        let frontier: FrontierResult;
        if (!evalResult.ok) {
          frontier = {
            ok: false,
            failure: {
              code: evalResult.error?.code ?? "evaluation_failed",
              message: evalResult.error?.message ?? "isolated evaluation failed",
              reason: null,
            },
          };
        } else {
          frontier = parseNormalizedOutcome(runId, historyMap(doc.history), evalResult.value);
          if (frontier.ok) {
            const outcome = frontier.outcome;
            await options.hooks.afterEvaluate?.({
              runId,
              kind: outcome.kind,
              commandCount: outcome.kind === "blocked" ? outcome.commands.length : 0,
              pendingCount: outcome.kind === "blocked" ? outcome.pendingKeys.length : 0,
              reason: outcome.kind === "fatal" ? outcome.reason : null,
            });
          }
        }
        if (!frontier.ok) {
          await CommitTerminalFailure(runtime, context, runId, frontier.failure);
          return;
        }
        const outcome = frontier.outcome;
        if (outcome.kind === "fatal") {
          await CommitTerminalFailure(runtime, context, runId, {
            code: outcome.code,
            message: outcome.message,
            reason: outcome.reason,
          });
          return;
        }
        if (outcome.kind === "complete") {
          await runtime.commit(async (tx) => {
            const current = await tx.doc(EffectsDocFamily, runId, emptyDocSeed(runId));
            const cursor = current.cursor + 1;
            current.status = "completed";
            current.cursor = cursor;
            current.events.push({ cursor, type: "run_completed", key: null, detail: null });
            current.terminal = { kind: "completed", result: cloneJson(outcome.result), failure: null };
            return {
              status: "terminal" as const,
              outcome: { status: "completed" as const, result: cloneJson(outcome.result) },
            };
          }, context);
          return;
        }
        if (outcome.kind === "operation_failure") {
          await runtime.commit(async (tx) => {
            const current = await tx.doc(EffectsDocFamily, runId, emptyDocSeed(runId));
            const cursor = current.cursor + 1;
            current.status = "failed";
            current.cursor = cursor;
            current.events.push({ cursor, type: "run_failed", key: null, detail: outcome.failure.code });
            const failure: ReplayFailure = {
              code: outcome.failure.code,
              message: outcome.failure.message,
              reason: null,
            };
            current.terminal = { kind: "failed", result: null, failure };
            return terminalFailureState(failure);
          }, context);
          return;
        }
        if (outcome.commands.length === 0) {
          const waitEntry = chooseWaitEntry(doc.history, doc.script.settlementOrder);
          if (waitEntry === null || waitEntry.childTaskId === null) {
            await CommitTerminalFailure(runtime, context, runId, {
              code: NONDETERMINISTIC_CODE,
              message: "blocked outcome with neither commands nor pending operations",
              reason: "invalid_command",
            });
            return;
          }
          await runtime.commit(async (tx) => {
            const current = await tx.doc(EffectsDocFamily, runId, emptyDocSeed(runId));
            if (current.fence.cancelled) {
              return { status: "terminal" as const, outcome: { status: "aborted" as const, result: { cancelled: true } } };
            }
            const currentWait = chooseWaitEntry(current.history, current.script.settlementOrder) ?? waitEntry;
            return {
              status: "waiting" as const,
              on: [Number(currentWait.childTaskId) as TaskId],
              policy: "allSettled" as const,
              checkpoint: { phase: "settle" as const, step: step + 1 },
            };
          }, context);
          return;
        }
        await options.hooks.beforeDispatchCommit?.();
        let createdChildren = 0;
        await runtime.commit(async (tx) => {
          const current = await tx.doc(EffectsDocFamily, runId, emptyDocSeed(runId));
          if (current.fence.cancelled) {
            return { status: "terminal" as const, outcome: { status: "aborted" as const, result: { cancelled: true } } };
          }
          const existingKeys = new Set(current.history.map((entry) => entry.key));
          for (const command of outcome.commands) {
            if (existingKeys.has(command.key)) {
              const cursor = current.cursor + 1;
              current.status = "failed";
              current.cursor = cursor;
              current.events.push({ cursor, type: "run_failed", key: null, detail: NONDETERMINISTIC_CODE });
              const failure: ReplayFailure = {
                code: NONDETERMINISTIC_CODE,
                message: `command already exists in history: ${command.key}`,
                reason: "historical_operation",
              };
              current.terminal = { kind: "failed", result: null, failure };
              return terminalFailureState(failure);
            }
            existingKeys.add(command.key);
            const cursor = current.cursor + 1;
            current.cursor = cursor;
            current.events.push({ cursor, type: "dispatch_intent", key: command.key, detail: command.argDigest });
            if (command.kind === "parallel") {
              current.history.push({
                key: command.key,
                branchPath: command.branchPath,
                ordinal: command.ordinal,
                kind: "parallel",
                schemaCanonical: null,
                schemaDigest: null,
                argCanonical: command.argCanonical,
                argDigest: command.argDigest,
                branchCount: command.branchCount,
                concurrency: command.concurrency,
                status: "settled",
                attempt: 0,
                attempts: 0,
                childTaskId: null,
                launchIds: [],
                result: null,
                failure: null,
                attemptFailures: [],
              });
              current.reservations.operations += 1;
            } else {
              const attempt = 1;
              const launchId = `${command.key}#${String(attempt)}`;
              const outcomeSeq = current.script.outcomes[command.key] ?? [];
              const outcomeSpec: ReplayOutcomeSpec = outcomeSeq[0] ?? {
                kind: "failure",
                failure: { code: "missing_scripted_outcome", message: `no scripted outcome for ${command.key}` },
              };
              const childInput: ChildInput = {
                runId,
                key: command.key,
                branchPath: command.branchPath,
                ordinal: command.ordinal,
                kind: command.kind,
                attempt,
                launchId,
                outcome: cloneJson(outcomeSpec),
              };
              const childId = await tx.createTask(options.childTask, childInput, {
                ownership: { kind: "task" as const, taskId: task.id },
              });
              createdChildren += 1;
              current.history.push({
                key: command.key,
                branchPath: command.branchPath,
                ordinal: command.ordinal,
                kind: command.kind,
                schemaCanonical: command.schemaCanonical,
                schemaDigest: command.schemaDigest,
                argCanonical: command.argCanonical,
                argDigest: command.argDigest,
                branchCount: null,
                concurrency: null,
                status: "pending",
                attempt,
                attempts: 1,
                childTaskId: String(childId),
                launchIds: [launchId],
                result: null,
                failure: null,
                attemptFailures: [],
              });
              current.reservations.operations += 1;
              current.reservations.workers += 1;
              current.reservations.attempts += 1;
              current.reservations.activeWorkers += 1;
            }
          }
          current.status = createdChildren > 0 ? "waiting" : "running";
          if (createdChildren > 0) {
            const waitEntry = chooseWaitEntry(current.history, current.script.settlementOrder);
            if (waitEntry === null || waitEntry.childTaskId === null) {
              throw new ReplayProbeError("missing_pending_child", "dispatch created children without a pending entry");
            }
            return {
              status: "waiting" as const,
              on: [Number(waitEntry.childTaskId) as TaskId],
              policy: "allSettled" as const,
              checkpoint: { phase: "settle" as const, step: step + 1 },
            };
          }
          return {
            status: "running" as const,
            checkpoint: { phase: "evaluate" as const, step: step + 1 },
          };
        }, context);
        if (createdChildren > 0) await options.hooks.afterDispatchCommit?.();
      },

      settle: async (task, runtime, context) => {
        const runId = task.input.runId;
        const step = task.state.checkpoint.step;
        const doc = await runtime.snapshot(EffectsDocFamily, runId, context);
        if (doc === undefined) throw new ReplayProbeError("run_unknown", `no effect document for run ${runId}`);
        const pendingEntries = doc.history.filter((entry) => entry.status === "pending" && entry.childTaskId !== null);
        const terminalMatches: Array<{ entry: ReplayHistoryEntry; childTaskId: number }> = [];
        for (const entry of pendingEntries) {
          const childId = Number(entry.childTaskId) as TaskId<JsonValue>;
          const record = await runtime.getTask(childId, context);
          if (record !== undefined && (record.state.status === "terminal" || record.state.status === "completing")) {
            terminalMatches.push({ entry, childTaskId: Number(entry.childTaskId) });
          }
        }
        if (terminalMatches.length === 0) {
          const waitEntry = chooseWaitEntry(doc.history, doc.script.settlementOrder);
          if (waitEntry === null || waitEntry.childTaskId === null) {
            await CommitTerminalFailure(runtime, context, runId, {
              code: "run_waiting_empty",
              message: "root woke with no terminal or pending child",
              reason: null,
            });
            return;
          }
          await runtime.commit(async (tx) => {
            const current = await tx.doc(EffectsDocFamily, runId, emptyDocSeed(runId));
            const currentWait = chooseWaitEntry(current.history, current.script.settlementOrder) ?? waitEntry;
            return {
              status: "waiting" as const,
              on: [Number(currentWait.childTaskId) as TaskId],
              policy: "allSettled" as const,
              checkpoint: { phase: "settle" as const, step: step + 1 },
            };
          }, context);
          return;
        }
        const outcomes = await runtime.outcomes(
          terminalMatches.map((match) => match.childTaskId as TaskId<JsonValue>),
          context,
        );
        const byChildId = new Map<number, TaskOutcome<JsonValue>>();
        for (let i = 0; i < terminalMatches.length; i += 1) {
          const outcome = outcomes[i];
          if (outcome !== undefined) byChildId.set(terminalMatches[i]!.childTaskId, outcome);
        }
        await options.hooks.beforeSettlementCommit?.();
        await runtime.commit(async (tx) => {
          const current = await tx.doc(EffectsDocFamily, runId, emptyDocSeed(runId));
          if (current.fence.cancelled) {
            return { status: "terminal" as const, outcome: { status: "aborted" as const, result: { cancelled: true } } };
          }
          for (const entry of current.history) {
            if (entry.status !== "pending" || entry.childTaskId === null) continue;
            const outcome = byChildId.get(Number(entry.childTaskId));
            if (outcome === undefined) continue;
            const cursor = current.cursor + 1;
            current.cursor = cursor;
            if (outcome.status === "completed") {
              entry.status = "settled";
              entry.result = cloneJson(outcome.result);
              entry.failure = null;
              current.reservations.activeWorkers = Math.max(0, current.reservations.activeWorkers - 1);
              current.events.push({ cursor, type: "settlement", key: entry.key, detail: "success" });
            } else {
              const failure = failureFromTaskOutcome(outcome, entry.key);
              const outcomeSeq = current.script.outcomes[entry.key] ?? [];
              const nextOutcome = outcomeSeq[entry.attempts];
              const canRetry = entry.attempts < current.script.maxAttempts && nextOutcome !== undefined;
              if (canRetry) {
                const previousLaunchId = entry.launchIds[entry.launchIds.length - 1] ?? `${entry.key}#${String(entry.attempt)}`;
                entry.attemptFailures.push({ attempt: entry.attempt, failure, launchId: previousLaunchId });
                const attempt = entry.attempts + 1;
                const launchId = `${entry.key}#${String(attempt)}`;
                const childInput: ChildInput = {
                  runId,
                  key: entry.key,
                  branchPath: entry.branchPath,
                  ordinal: entry.ordinal,
                  kind: entry.kind,
                  attempt,
                  launchId,
                  outcome: cloneJson(nextOutcome),
                };
                const childIdNew = await tx.createTask(options.childTask, childInput, {
                  ownership: { kind: "task" as const, taskId: task.id },
                });
                entry.attempt = attempt;
                entry.attempts = attempt;
                entry.childTaskId = String(childIdNew);
                entry.launchIds.push(launchId);
                entry.result = null;
                entry.failure = null;
                current.reservations.attempts += 1;
                current.events.push({ cursor, type: "retry", key: entry.key, detail: failure.code });
              } else {
                entry.status = "failed";
                entry.result = null;
                entry.failure = failure;
                current.reservations.activeWorkers = Math.max(0, current.reservations.activeWorkers - 1);
                current.events.push({ cursor, type: "settlement", key: entry.key, detail: failure.code });
              }
            }
          }
          current.status = "running";
          return {
            status: "running" as const,
            checkpoint: { phase: "evaluate" as const, step: step + 1 },
          };
        }, context);
        await options.hooks.afterSettlementCommit?.();
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(
        () => ({ status: "terminal" as const, outcome: { status: "aborted" as const, result: { cancelled: true } } }),
        context,
      );
    },
  });
}

async function CommitTerminalFailure(
  runtime: TaskRuntime<RootInput, RootCheckpoint, JsonValue, object>,
  context: Context,
  runId: string,
  failure: ReplayFailure,
): Promise<void> {
  await runtime.commit(async (tx: Tx) => {
    const current = await tx.doc(EffectsDocFamily, runId, emptyDocSeed(runId));
    const cursor = current.cursor + 1;
    current.status = "failed";
    current.cursor = cursor;
    current.events.push({ cursor, type: "run_failed", key: null, detail: failure.code });
    current.terminal = {
      kind: "failed",
      result: null,
      failure: { code: failure.code, message: failure.message, reason: failure.reason },
    };
    return terminalFailureState(failure);
  }, context);
}

// ------------------------------------------------------------------ host

export interface ReplayHostOptions {
  readonly home: string;
  readonly evaluator: ReplayEvaluator;
  readonly hooks?: ReplayHostHooks;
}

export interface ReplayHost {
  readonly home: string;
  readonly harness: Harness;
  readonly root: Awaited<ReturnType<Harness["root"]>>;
  readonly hooks: ReplayHostHooks;
  admit(input: ReplayAdmitInput): Promise<{ runId: string; rootTaskId: string; created: boolean }>;
  resume(): void;
  waitForTerminal(runId: string): Promise<ReplayTerminalSummary>;
  snapshotDoc(runId: string): Promise<ReplayEffectsDoc | undefined>;
  snapshotHistory(runId: string): Promise<ReplayHistoryEntry[]>;
  inspect(runId: string): Promise<ReplayInspection>;
  close(): Promise<void>;
}

export async function openReplayHost(options: ReplayHostOptions): Promise<ReplayHost> {
  const home = options.home;
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const context = BACKGROUND_CONTEXT;
  const hooks = options.hooks ?? {};
  const taskOptions = {
    hooks,
    evaluator: options.evaluator,
    home,
    context,
  } as TaskOptions;
  const childTask = makeChildTask(taskOptions);
  taskOptions.childTask = childTask;
  const rootTask = rootTaskDefinition(taskOptions);
  const registry = createRegistry();
  registry.install(defineExtension({ name: "argos.v2.replay.probe", tasks: [rootTask, childTask] }));
  const storage = await openNodeSqliteStorage(join(home, "replay.sqlite"));
  const harness = await Harness.open(
    storage,
    {
      models: createStubModels(),
      registry,
      now: () => 1_000,
      onReport: () => {
        // Tests inspect durable state; an unexpected report surfaces as a failed task outcome.
      },
    },
    context,
  );
  const root = await harness.root(context);
  let closed = false;

  async function snapshotDoc(runId: string): Promise<ReplayEffectsDoc | undefined> {
    const value = await harness.snapshot(EffectsDocFamily, runId, context);
    return value === undefined ? undefined : cloneJson(value);
  }

  async function admit(input: ReplayAdmitInput): Promise<{ runId: string; rootTaskId: string; created: boolean }> {
    const script = normalizeScript(input.script);
    const artifact: ReplayArtifact = {
      compiled: input.artifact.compiled,
      sdkRuntime: input.artifact.sdkRuntime,
      input: cloneJson(input.artifact.input),
    };
    if (typeof artifact.compiled !== "string" || artifact.compiled.length === 0) throw new ReplayProbeError("invalid_request", "compiled artifact is empty");
    if (typeof artifact.sdkRuntime !== "string" || artifact.sdkRuntime.length === 0) throw new ReplayProbeError("invalid_request", "sdk runtime is empty");
    canonicalize(artifact.input);
    const seedHistory = input.seedHistory === undefined ? [] : cloneJson(input.seedHistory as unknown as JsonValue);
    if (!Array.isArray(seedHistory)) throw new ReplayProbeError("invalid_request", "seed history must be an array");
    let result: { runId: string; rootTaskId: string; created: boolean } | undefined;
    await hooks.beforeAdmissionCommit?.();
    await harness.commit(async (tx) => {
      const existing = await tx.doc(EffectsDocFamily, input.runId, emptyDocSeed(input.runId));
      if (existing.rootTaskId !== "") throw new ReplayProbeError("run_exists", `run ${input.runId} already exists`);
      const taskId = await tx.createTask(
        rootTask,
        { runId: input.runId },
        { ownership: { kind: "conversation" as const }, conversationId: root.id },
      );
      const rootTaskId = String(taskId);
      const cursor = 1;
      existing.runId = input.runId;
      existing.requestId = input.requestId;
      existing.rootTaskId = rootTaskId;
      existing.status = "admitted";
      existing.cursor = cursor;
      existing.events = [{ cursor, type: "run_admitted", key: null, detail: null }];
      existing.artifact = artifact;
      existing.script = script;
      existing.history = seedHistory as ReplayHistoryEntry[];
      existing.reservations = { operations: 0, workers: 0, attempts: 0, activeWorkers: 0 };
      existing.terminal = null;
      existing.fence = { cancelled: false, at: null };
      result = { runId: input.runId, rootTaskId, created: true };
    }, context);
    await hooks.afterAdmissionCommit?.();
    if (result === undefined) throw new ReplayProbeError("admission_missing", "admission produced no result");
    return result;
  }

  async function waitForTerminal(runId: string): Promise<ReplayTerminalSummary> {
    const doc = await snapshotDoc(runId);
    if (doc === undefined || doc.rootTaskId === "") throw new ReplayProbeError("run_unknown", `no effect document for run ${runId}`);
    harness.resume();
    const settled = await harness.waitForTask(Number(doc.rootTaskId) as TaskId, context);
    const outcome = settled.state.outcome;
    const finalDoc = await snapshotDoc(runId);
    return {
      rootTaskId: doc.rootTaskId,
      outcomeStatus: outcome.status,
      outcomeResult: outcome.status === "completed" ? outcome.result : null,
      outcomeError: outcome.status === "failed" || outcome.status === "faulted" ? outcome.error.message : null,
      terminal: finalDoc?.terminal ?? null,
    };
  }

  async function inspect(runId: string): Promise<ReplayInspection> {
    void runId;
    const records = await harness.commit(async (tx) => {
      const collected: TaskRecord<JsonValue, JsonValue, JsonValue>[] = [];
      let cursor: Parameters<Tx["scanTasks"]>[2];
      for (;;) {
        const page = await tx.scanTasks({}, 100, cursor);
        collected.push(...page.items);
        if (page.next === undefined) break;
        cursor = page.next;
      }
      return collected;
    }, context);
    const rootRecords = records.filter((record) => record.kind === ROOT_TASK_NAME);
    const childRecords = records.filter((record) => record.kind === CHILD_TASK_NAME);
    return {
      totalTasks: records.length,
      rootTasks: rootRecords.length,
      childTasks: childRecords.length,
      liveTasks: records.filter((record) => record.state.status !== "terminal" && record.state.status !== "completing").length,
      childTaskIds: childRecords.map((record) => String(record.id)),
      taskSummaries: records.map((record) => {
        const state = record.state;
        let outcomeStatus: string | null = null;
        let outcomeError: string | null = null;
        if (state.status === "terminal" || state.status === "completing") {
          outcomeStatus = state.outcome.status;
          if (state.outcome.status === "failed" || state.outcome.status === "faulted") outcomeError = state.outcome.error.message;
        }
        return {
          id: String(record.id),
          kind: record.kind,
          owner: record.owner === undefined ? null : String(record.owner),
          status: state.status,
          outcomeStatus,
          outcomeError,
        };
      }),
    };
  }

  return {
    home,
    harness,
    root,
    hooks,
    admit,
    resume: () => {
      harness.resume();
    },
    waitForTerminal,
    snapshotDoc,
    snapshotHistory: async (runId) => {
      const doc = await snapshotDoc(runId);
      return doc === undefined ? [] : doc.history;
    },
    inspect,
    close: async () => {
      if (closed) return;
      closed = true;
      await harness.close(context);
    },
  };
}

// ------------------------------------------------------------------ owner child entry

const BARRIER_MESSAGE_KIND = "argos.v2.barrier";
const RELEASE_MESSAGE_KIND = "argos.v2.barrier.release";

interface BarrierClient {
  arrive(name: string): Promise<void>;
}

function createOwnerBarrierClient(): BarrierClient {
  const pending = new Map<string, () => void>();
  process.on("message", (message: unknown) => {
    if (!isRecord(message)) return;
    if (message["kind"] === RELEASE_MESSAGE_KIND && typeof message["name"] === "string") {
      const resolve = pending.get(message["name"]);
      if (resolve !== undefined) {
        pending.delete(message["name"]);
        resolve();
      }
    }
  });
  return {
    arrive: async (name) => {
      await new Promise<void>((resolve) => {
        pending.set(name, resolve);
        if (typeof process.send !== "function") throw new Error("owner process has no IPC channel");
        process.send({ kind: BARRIER_MESSAGE_KIND, name });
      });
    },
  };
}

export interface ReplayOwnerOptions {
  readonly evaluator: ReplayEvaluator;
}

export async function runReplayOwnerMain(argv: readonly string[], options: ReplayOwnerOptions): Promise<void> {
  let home: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--home" && argv[i + 1] !== undefined) {
      home = argv[i + 1];
      i += 1;
    }
  }
  if (home === undefined) throw new Error("owner requires --home");
  const configPath = join(home, "replay-config.json");
  const config = JSON.parse(readFileSync(configPath, "utf8")) as { admit: ReplayAdmitInput };
  const barriers = createOwnerBarrierClient();
  const hooks: ReplayHostHooks = {
    afterDispatchCommit: async () => {
      await barriers.arrive("after-dispatch");
    },
    beforeChildCommit: async (input) => {
      await barriers.arrive(`child-before:${input.key}:${String(input.attempt)}`);
    },
    afterChildCommit: async (input) => {
      await barriers.arrive(`child-after:${input.key}:${String(input.attempt)}`);
    },
  };
  const host = await openReplayHost({ home, evaluator: options.evaluator, hooks });
  try {
    await host.admit(config.admit);
    host.resume();
    await host.waitForTerminal(config.admit.runId);
  } finally {
    await host.close();
  }
}
