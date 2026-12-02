/**
 * The deterministic fake executor behind `ARGOS_FAKE_PASEO=1` (tests only).
 *
 * `argos serve` uses this when the environment flag is set: every agent step "launches" a fake
 * agent and reports `done` on its first status poll, so a playbook advances without a Paseo
 * daemon, a model, or a network socket. Gate steps still wait for a human decision and script
 * steps still run for real, which is exactly what the end-to-end durability tests need.
 *
 * Two modes:
 *
 * - **In-memory** (default, `createFakeStepExecutor()`): the unit-test fake. Nothing is written.
 * - **File-backed** (`statePath` set; `argos serve` passes `$ARGOS_HOME`): the agent registry is
 *   persisted as `fake-paseo.json` and every creation is appended to
 *   `fake-paseo-launches.jsonl`. That is what lets a `SIGKILL`ed `argos serve` restart and adopt
 *   the agents it created in its previous lifetime instead of launching them twice (Phase 10,
 *   D17). The JSONL ledger is the source of truth for adoption; the JSON file is the readable
 *   snapshot plus the next id.
 *
 * Test-only environment knobs (read by `argos serve`, never by production code paths):
 *
 * - `ARGOS_FAKE_PASEO=1` — select this executor.
 * - `ARGOS_FAKE_PASEO_DIR` — state directory; defaults to `$ARGOS_HOME`.
 * - `ARGOS_FAKE_PASEO_BLOCK_STEP=<stepId>` — every agent of that step reports `running` until
 *   the release file exists. Used to hold a run mid-step for the kill/restart scenario.
 * - `ARGOS_FAKE_PASEO_RELEASE_FILE=<path>` — the file whose appearance releases the blocked step
 *   (checked on every status poll; the E2E playbook polls every 50 ms).
 * - `ARGOS_FAKE_PASEO_OUTAGE_STEP=<stepId>` — that step's agent reports one provider outage
 *   (`continueReason: "outage"`, with usage) before succeeding. Used to exercise a
 *   `continue: { max }` step end to end without a real daemon.
 * - `ARGOS_FAKE_PASEO_OUTAGE_TIMES=<n>` — how many outages the named step reports (default 1).
 *
 * A `continue` send is recorded in a bounded, ids/numbers-only ledger inside `fake-paseo.json`
 * (`sends`); it never creates an agent and never stores the prompt text.
 *
 * It is intentionally shipped on `@thaodangspace/argos-core/paseo` (no SDK import) so both the CLI and the
 * Phase 10 E2E can share one fake instead of growing two divergent ones.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type {
  AgentLaunch,
  AgentStatusInput,
  ContinueInput,
  LaunchInput,
  StepAgentStatus,
  StepExecutor,
} from "../durable/context.js";
import type { ProviderCatalog } from "./port.js";

/** One fake agent, as persisted in `fake-paseo.json` and `fake-paseo-launches.jsonl`. */
export interface FakePaseoAgent {
  readonly requestId: string;
  readonly agentId: string;
  readonly stepId: string;
  readonly attempt: number;
  /** Creation time (epoch ms). */
  readonly at: number;
  /** The `argos serve` process that created the agent (proves the cross-lifetime ledger). */
  readonly pid: number;
}

export interface FakeStepExecutorOptions {
  /** Complete an attempt after this many status polls (default 1, i.e. immediately). */
  readonly completeAfterPolls?: number;
  /**
   * Persist agents and the creation ledger in this directory (Phase 10 E2E). Omit for the
   * in-memory unit-test fake.
   */
  readonly statePath?: string;
  /** Environment used for the block/release knobs; default `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Blocked step id override (default `ARGOS_FAKE_PASEO_BLOCK_STEP`). */
  readonly blockStep?: string;
  /** Release file override (default `ARGOS_FAKE_PASEO_RELEASE_FILE`). */
  readonly releaseFile?: string;
  /** Outage step override (default `ARGOS_FAKE_PASEO_OUTAGE_STEP`). */
  readonly outageStep?: string;
  /** Outage count override (default `ARGOS_FAKE_PASEO_OUTAGE_TIMES`, else 1). */
  readonly outageTimes?: number;
}

/**
 * One continue send as `fake-paseo.json` records it. Ids and numbers only: the prompt text is a
 * constant the adapter owns and is never stored, and neither is anything it could carry.
 */
export interface FakePaseoSend {
  readonly requestId: string;
  readonly agentId: string;
  readonly stepId: string;
  /** 1-based send index within the agent: one entry per send, in order. */
  readonly n: number;
  readonly at: number;
  readonly pid: number;
}

/**
 * How many send entries `fake-paseo.json` keeps (the newest win). It bounds a long E2E's snapshot;
 * a test that ever needs more sends than this is welcome to raise it deliberately.
 */
export const FAKE_PASEO_SEND_LIMIT = 100;

/** File names inside the state directory; exported so tests can assert the layout. */
export const FAKE_PASEO_STATE_FILE = "fake-paseo.json";
export const FAKE_PASEO_LAUNCHES_FILE = "fake-paseo-launches.jsonl";

interface MutableAgent extends FakePaseoAgent {
  polls: number;
  /** Continue sends this agent received (in memory; the persisted proof is the `sends` ledger). */
  sends: number;
  /** Polls since the latest send; one `running` poll must precede the next scripted outage. */
  pollsAfterSend: number;
}

function isAgentRecord(value: unknown): value is FakePaseoAgent {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Partial<FakePaseoAgent>;
  return (
    typeof record.requestId === "string" &&
    typeof record.agentId === "string" &&
    typeof record.stepId === "string" &&
    typeof record.attempt === "number" &&
    typeof record.at === "number" &&
    typeof record.pid === "number"
  );
}

/** Read every valid line of an append-only JSONL ledger (a torn tail line is ignored). */
function readLedger(file: string): FakePaseoAgent[] {
  if (!existsSync(file)) return [];
  const result: FakePaseoAgent[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const text = line.trim();
    if (text === "") continue;
    try {
      const parsed: unknown = JSON.parse(text);
      if (isAgentRecord(parsed)) result.push(parsed);
    } catch {
      // A kill during an append can leave a partial final line; the next create rewrites state.
    }
  }
  return result;
}

function isSendRecord(value: unknown): value is FakePaseoSend {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Partial<FakePaseoSend>;
  return (
    typeof record.requestId === "string" &&
    typeof record.agentId === "string" &&
    typeof record.stepId === "string" &&
    typeof record.n === "number" &&
    Number.isInteger(record.n) &&
    record.n >= 1 &&
    typeof record.at === "number" &&
    typeof record.pid === "number"
  );
}

/**
 * The file-backed agent registry. The JSONL ledger is authoritative (append-only, survives a
 * `SIGKILL`); `fake-paseo.json` is rewritten atomically as a readable snapshot.
 */
function createFileState(directory: string) {
  const stateFile = join(directory, FAKE_PASEO_STATE_FILE);
  const launchesFile = join(directory, FAKE_PASEO_LAUNCHES_FILE);
  mkdirSync(directory, { recursive: true, mode: 0o700 });

  const byRequest = new Map<string, MutableAgent>();
  const byAgent = new Map<string, MutableAgent>();
  const sends: FakePaseoSend[] = [];
  let nextId = 1;
  let loaded = false;

  const register = (record: FakePaseoAgent): MutableAgent => {
    const existing = byRequest.get(record.requestId);
    if (existing !== undefined) return existing;
    // `sends` is derived from the persisted ledger once it is loaded (see `load`), so a restarted
    // executor resumes the scripted outage sequence instead of starting it over.
    const agent: MutableAgent = { ...record, polls: 0, sends: 0, pollsAfterSend: 0 };
    byRequest.set(agent.requestId, agent);
    byAgent.set(agent.agentId, agent);
    const numeric = Number.parseInt(agent.agentId.replace(/^fake-agent-/, ""), 10);
    if (Number.isInteger(numeric) && numeric >= nextId) nextId = numeric + 1;
    return agent;
  };

  const load = (): void => {
    if (loaded) return;
    loaded = true;
    for (const record of readLedger(launchesFile)) register(record);
    if (existsSync(stateFile)) {
      try {
        const parsed = JSON.parse(readFileSync(stateFile, "utf8")) as {
          nextId?: unknown;
          agents?: unknown;
          sends?: unknown;
        };
        if (Array.isArray(parsed.agents)) {
          for (const record of parsed.agents) if (isAgentRecord(record)) register(record);
        }
        if (Array.isArray(parsed.sends)) {
          for (const record of parsed.sends) if (isSendRecord(record)) sends.push(record);
        }
        if (typeof parsed.nextId === "number" && Number.isInteger(parsed.nextId)) {
          nextId = Math.max(nextId, parsed.nextId);
        }
      } catch {
        // A corrupt snapshot is not fatal: the ledger is authoritative for agents.
      }
    }
    // Every agent's send count is its own newest `n` in the persisted ledger, so a `SIGKILL` in the
    // middle of a continue resumes the sequence (`outage` → send → running → next outage) rather
    // than replaying the first outage the agent already survived.
    for (const agent of byRequest.values()) {
      agent.sends = 0;
      agent.pollsAfterSend = 0;
    }
    for (const entry of sends) {
      const agent = byRequest.get(entry.requestId);
      if (agent !== undefined && entry.n > agent.sends) agent.sends = entry.n;
    }
  };

  const snapshot = (): void => {
    const temporary = `${stateFile}.${process.pid}.tmp`;
    writeFileSync(
      temporary,
      `${JSON.stringify({ version: 1, nextId, agents: [...byRequest.values()], sends }, null, 2)}\n`,
      { mode: 0o600 },
    );
    renameSync(temporary, stateFile);
  };

  return {
    find(requestId: string): MutableAgent | undefined {
      load();
      return byRequest.get(requestId);
    },
    findByAgentId(agentId: string): MutableAgent | undefined {
      load();
      return byAgent.get(agentId);
    },
    create(input: { requestId: string; stepId: string; attempt: number }): MutableAgent {
      load();
      const record: FakePaseoAgent = {
        requestId: input.requestId,
        agentId: `fake-agent-${nextId}`,
        stepId: input.stepId,
        attempt: input.attempt,
        at: Date.now(),
        pid: process.pid,
      };
      nextId += 1;
      // Append first: the ledger is the adoption source after a crash. Then rewrite the readable
      // snapshot. A kill between the two leaves an adoptable ledger entry, never a duplicate.
      appendFileSync(launchesFile, `${JSON.stringify(record)}\n`, { mode: 0o600 });
      const agent = register(record);
      snapshot();
      return agent;
    },
    recordSend(entry: FakePaseoSend): void {
      load();
      sends.push(entry);
      if (sends.length > FAKE_PASEO_SEND_LIMIT) {
        sends.splice(0, sends.length - FAKE_PASEO_SEND_LIMIT);
      }
      snapshot();
    },
  };
}

/** In-memory executor: adopts by `requestId`, completes deterministically, never touches a socket. */
export function createFakeStepExecutor(options: FakeStepExecutorOptions = {}): StepExecutor {
  const completeAfterPolls = options.completeAfterPolls ?? 1;
  const env = options.env ?? process.env;
  const blockStep = options.blockStep ?? env["ARGOS_FAKE_PASEO_BLOCK_STEP"];
  const releaseFile = options.releaseFile ?? env["ARGOS_FAKE_PASEO_RELEASE_FILE"];
  const outageStep = options.outageStep ?? env["ARGOS_FAKE_PASEO_OUTAGE_STEP"];
  const configuredOutages =
    options.outageTimes ?? Number.parseInt(env["ARGOS_FAKE_PASEO_OUTAGE_TIMES"] ?? "1", 10);
  // A malformed or negative knob means the default; 0 disables the scripted outage.
  const outageTimes =
    Number.isInteger(configuredOutages) && configuredOutages >= 0 ? configuredOutages : 1;
  const state = options.statePath === undefined ? undefined : createFileState(options.statePath);
  const memory = new Map<string, MutableAgent>();
  const sends: FakePaseoSend[] = [];
  let nextId = 1;

  const adopt = (requestId: string): MutableAgent | undefined =>
    state === undefined ? memory.get(requestId) : state.find(requestId);

  const agentOf = (input: AgentStatusInput): MutableAgent | undefined =>
    state === undefined
      ? memory.get(input.requestId)
      : (state.find(input.requestId) ?? state.findByAgentId(input.agentId));

  /** The deterministic success a fake turn reports (never a transcript, never an output). */
  const outcomeOf = (input: AgentStatusInput): string =>
    input.outcomes.includes("success") ? "success" : (input.outcomes[0] ?? "success");
  const success = (input: AgentStatusInput, withUsage: boolean): StepAgentStatus => ({
    state: "done",
    outcome: outcomeOf(input),
    ...(withUsage ? { usage: { inputTokens: 1_500, outputTokens: 900 } } : {}),
  });

  /**
   * The test-only scripted outage: the named step's agent reports `continueReason: "outage"` (with
   * usage, as the adapter's predicate requires) once per turn until the knob's count is spent, and
   * one `running` poll follows each send so the durable protocol observes the send land before it
   * may continue again. Never reached by a production path.
   */
  const scripted = (agent: MutableAgent, input: AgentStatusInput): StepAgentStatus | undefined => {
    if (outageStep === undefined || agent.stepId !== outageStep || outageTimes === 0) {
      return undefined;
    }
    if (agent.sends > 0) agent.pollsAfterSend += 1;
    if (agent.sends >= outageTimes) return success(input, true);
    if (agent.sends === 0) {
      return {
        state: "done",
        errorCode: "step_failed",
        usage: { inputTokens: 1_200, outputTokens: 640 },
        continueReason: "outage",
      };
    }
    if (agent.pollsAfterSend < 2) return { state: "running" };
    return {
      state: "done",
      errorCode: "step_failed",
      usage: { inputTokens: 1_200, outputTokens: 640 },
      continueReason: "outage",
    };
  };

  const recordSend = (agent: MutableAgent): void => {
    agent.sends += 1;
    agent.pollsAfterSend = 0;
    const entry: FakePaseoSend = {
      requestId: agent.requestId,
      agentId: agent.agentId,
      stepId: agent.stepId,
      n: agent.sends,
      at: Date.now(),
      pid: process.pid,
    };
    if (state !== undefined) {
      state.recordSend(entry);
      return;
    }
    sends.push(entry);
    if (sends.length > FAKE_PASEO_SEND_LIMIT) {
      sends.splice(0, sends.length - FAKE_PASEO_SEND_LIMIT);
    }
  };

  const statusOf = (input: AgentStatusInput): StepAgentStatus => {
    const agent = agentOf(input);
    if (agent === undefined) return { state: "running" };
    // Test-only hold: an agent of the named step stays running until the release file appears.
    // Checked on every poll, so the playbook's `poll_ms` controls the pacing.
    if (blockStep !== undefined && agent.stepId === blockStep) {
      if (releaseFile === undefined || !existsSync(releaseFile)) return { state: "running" };
    }
    const outage = scripted(agent, input);
    if (outage !== undefined) return outage;
    agent.polls += 1;
    if (agent.polls < completeAfterPolls) return { state: "running" };
    return success(input, false);
  };

  return {
    async launch(input: LaunchInput): Promise<AgentLaunch> {
      const existing = adopt(input.requestId);
      if (existing !== undefined) return { agentId: existing.agentId };
      if (state !== undefined) {
        const agent = state.create({
          requestId: input.requestId,
          stepId: input.stepId,
          attempt: input.attempt,
        });
        return { agentId: agent.agentId };
      }
      const agent: MutableAgent = {
        requestId: input.requestId,
        agentId: `fake-agent-${nextId}`,
        stepId: input.stepId,
        attempt: input.attempt,
        at: Date.now(),
        pid: process.pid,
        polls: 0,
        sends: 0,
        pollsAfterSend: 0,
      };
      nextId += 1;
      memory.set(input.requestId, agent);
      return { agentId: agent.agentId };
    },

    async status(input: AgentStatusInput): Promise<StepAgentStatus> {
      return statusOf(input);
    },

    /**
     * FR20/FR24: re-enter the **same** agent after a scripted outage. The fake never creates an
     * agent here (so the E2E's "one creation per step" claim still holds) and never stores the
     * prompt text — only the ids, the send index, and the instant reach `fake-paseo.json`.
     */
    async continue(input: ContinueInput): Promise<void> {
      const agent = agentOf(input);
      if (agent === undefined) throw new Error(`fake paseo: no agent ${input.agentId} to continue`);
      recordSend(agent);
    },
  };
}

/** The provider catalog the fake advertises, so `startRun`'s FR24 check accepts common targets. */
export function fakeProviderCatalog(): ProviderCatalog {
  const models: Record<string, string[]> = {
    claude: ["opus", "sonnet"],
    codex: ["gpt"],
    opencode: ["build"],
    pi: ["default"],
  };
  return {
    providers: Object.entries(models).map(([provider, ids]) => ({
      provider,
      enabled: true,
      models: ids.map((id) => ({ provider, id })),
    })),
  };
}
