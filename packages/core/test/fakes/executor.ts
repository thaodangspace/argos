/**
 * In-memory `StepExecutor` for the durable tests.
 *
 * The map is keyed by `requestId` and lives for the whole test (it outlives a harness
 * close/reopen in the same process), which is exactly the point: a relaunched step must **adopt**
 * the existing agent instead of creating a second one. Every call is recorded so tests can assert
 * one creation per step across two harness lifetimes.
 *
 * Completion is manual (`complete(requestId)`) or poll-count based (`completeAfterPolls`); nothing
 * here uses a real timer, so the whole suite is deterministic. Launches can be blocked to
 * reproduce the crash window between the launch intent commit and the `agentId` commit.
 */

import { ArgosError, type ArgosErrorCode } from "../../src/errors.js";
import type { Scalar } from "../../src/playbook/ir.js";
import type {
  AgentLaunch,
  AgentStatusInput,
  ContinueInput,
  LaunchInput,
  StepAgentStatus,
  StepExecutor,
} from "../../src/durable/context.js";

export interface FakeAgentResult {
  readonly outcome?: string;
  readonly outputs?: Readonly<Record<string, Scalar>>;
  readonly errorCode?: ArgosErrorCode;
  readonly usage?: Readonly<Record<string, number>>;
  /** FR19: the adapter's outage classification (`status()` reports it on a failed turn). */
  readonly continueReason?: "outage";
}

/** One scripted status poll: a `running` observation, or a result that finishes the attempt. */
export type FakePoll = "running" | FakeAgentResult;

/** One `continue()` send the step task made (the at-most-once ledger the tests assert on). */
export interface FakeContinueCall {
  readonly requestId: string;
  readonly agentId: string;
  readonly sendIndex: number;
  readonly text: string;
}

export interface FakeAgent {
  readonly requestId: string;
  readonly agentId: string;
  readonly runId: string;
  readonly stepId: string;
  readonly attempt: number;
  readonly label: string;
  readonly cwd: string;
  readonly target?: string;
  /** The prompt the run task handed to the executor (with `{{ feedback }}` rendered). */
  readonly prompt?: string;
  /** Feedback the run task attached to this attempt (`{{ feedback }}`), if any. */
  readonly feedback?: string;
  status: "running" | "done";
  result: FakeAgentResult;
  /** Poll outcomes consumed before the manual `complete`/`completeAfterPolls` logic runs. */
  script: FakePoll[];
  polls: number;
}

export interface FakeExecutorOptions {
  /** Complete automatically after this many status polls; undefined = manual only. */
  readonly completeAfterPolls?: number;
  /** Outcome reported on completion; default `"success"` (the engine test helper's default). */
  readonly defaultOutcome?: string;
  /**
   * Decide the completion of one attempt on every status poll: returning a result completes it.
   * This is how loop/gate tests script outcomes per attempt without counting polls.
   */
  readonly complete?: (agent: FakeAgent) => FakeAgentResult | undefined;
}

interface LaunchGate {
  readonly promise: Promise<void>;
  readonly release: () => void;
}

function gate(): LaunchGate {
  let release = (): void => undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

interface LaunchFailure {
  readonly code: ArgosErrorCode;
  /** Calls still to refuse before the adopt-or-create path runs. */
  remaining: number;
}

export class FakeExecutor implements StepExecutor {
  readonly agents = new Map<string, FakeAgent>();
  /** Every `launch()` invocation, in order. A second entry for one id means "adopted". */
  readonly launchCalls: string[] = [];
  /** Request ids that actually created an agent (exactly once per step). */
  readonly creations: string[] = [];
  /** Every `continue()` invocation, in order (FR21's at-most-once ledger). */
  readonly continueCalls: FakeContinueCall[] = [];
  readonly #gates = new Map<string, LaunchGate>();
  readonly #continueGates = new Map<string, LaunchGate>();
  readonly #launchFailures = new Map<string, LaunchFailure>();
  readonly #launchFailuresAfterCreate = new Map<string, LaunchFailure>();
  readonly #continueFailures = new Map<string, LaunchFailure>();
  readonly #options: FakeExecutorOptions;
  #nextAgent = 1;

  constructor(options: FakeExecutorOptions = {}) {
    this.#options = options;
  }

  async launch(input: LaunchInput): Promise<AgentLaunch> {
    this.launchCalls.push(input.requestId);
    const failure = this.#launchFailures.get(input.requestId);
    if (failure !== undefined && failure.remaining > 0) {
      failure.remaining -= 1;
      if (failure.remaining === 0) this.#launchFailures.delete(input.requestId);
      throw new ArgosError(
        failure.code,
        `FakeExecutor: ${failure.code} while launching ${input.requestId}`,
      );
    }
    let agent = this.agents.get(input.requestId);
    if (agent === undefined) {
      const created: FakeAgent = {
        requestId: input.requestId,
        agentId: `agent-${this.#nextAgent}`,
        runId: input.runId,
        stepId: input.stepId,
        attempt: input.attempt,
        label: input.label,
        cwd: input.cwd,
        ...(input.target === undefined ? {} : { target: input.target }),
        ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
        ...(input.feedback === undefined ? {} : { feedback: input.feedback }),
        status: "running",
        result: {},
        script: [],
        polls: 0,
      };
      this.#nextAgent += 1;
      this.agents.set(input.requestId, created);
      this.creations.push(input.requestId);
      agent = created;
    }
    // The post-create refusal is checked *after* the adopt-or-create block: the next call for this
    // id then adopts the agent the throwing call already created.
    const afterCreate = this.#launchFailuresAfterCreate.get(input.requestId);
    if (afterCreate !== undefined && afterCreate.remaining > 0) {
      afterCreate.remaining -= 1;
      if (afterCreate.remaining === 0) this.#launchFailuresAfterCreate.delete(input.requestId);
      throw new ArgosError(
        afterCreate.code,
        `FakeExecutor: ${afterCreate.code} after creating ${input.requestId}`,
      );
    }
    const blocked = this.#gates.get(input.requestId);
    if (blocked !== undefined) await blocked.promise;
    return {
      agentId: agent.agentId,
      ...(agent.target === undefined ? {} : { target: agent.target }),
    };
  }

  async status(input: AgentStatusInput): Promise<StepAgentStatus> {
    const agent = this.agents.get(input.requestId);
    if (agent === undefined) return { state: "running" };
    agent.polls += 1;
    // A scripted poll wins over the poll-count/manual completion paths: it is how a test scripts
    // an outage, the `running` observation that proves a continue landed, and the final result.
    const polled = agent.script.shift();
    if (polled === "running") {
      agent.status = "running";
      return { state: "running" };
    }
    if (polled !== undefined) {
      agent.status = "done";
      agent.result = { outcome: this.#options.defaultOutcome ?? "success", ...polled };
    } else if (agent.status === "running" && this.#options.completeAfterPolls !== undefined) {
      if (agent.polls >= this.#options.completeAfterPolls) {
        agent.status = "done";
        agent.result = { outcome: this.#options.defaultOutcome ?? "success" };
      }
    }
    if (agent.status === "running" && this.#options.complete !== undefined) {
      const scripted = this.#options.complete(agent);
      if (scripted !== undefined) {
        agent.status = "done";
        agent.result = { outcome: this.#options.defaultOutcome ?? "success", ...scripted };
      }
    }
    if (agent.status === "running") return { state: "running" };
    return {
      state: "done",
      ...(agent.result.outcome === undefined ? {} : { outcome: agent.result.outcome }),
      ...(agent.result.outputs === undefined ? {} : { outputs: agent.result.outputs }),
      ...(agent.result.errorCode === undefined ? {} : { errorCode: agent.result.errorCode }),
      ...(agent.result.usage === undefined ? {} : { usage: agent.result.usage }),
      ...(agent.result.continueReason === undefined
        ? {}
        : { continueReason: agent.result.continueReason }),
    };
  }

  /**
   * FR16/FR20: re-enter the same agent's session. Records the send **before** any scripted failure
   * or block, so a crash mid-send still shows exactly one attempted send (the at-most-once ledger).
   */
  async continue(input: ContinueInput): Promise<void> {
    this.continueCalls.push({
      requestId: input.requestId,
      agentId: input.agentId,
      sendIndex: input.sendIndex,
      text: input.text,
    });
    const failure = this.#continueFailures.get(input.requestId);
    if (failure !== undefined && failure.remaining > 0) {
      failure.remaining -= 1;
      if (failure.remaining === 0) this.#continueFailures.delete(input.requestId);
      throw new ArgosError(
        failure.code,
        `FakeExecutor: ${failure.code} while continuing ${input.requestId}`,
      );
    }
    const blocked = this.#continueGates.get(input.requestId);
    if (blocked !== undefined) await blocked.promise;
  }

  /** Mark one attempt done with an optional result. */
  complete(requestId: string, result: FakeAgentResult = {}): void {
    const agent = this.agents.get(requestId);
    if (agent === undefined) throw new Error(`FakeExecutor: unknown requestId ${requestId}`);
    agent.status = "done";
    agent.result = {
      outcome: this.#options.defaultOutcome ?? "success",
      ...result,
    };
  }

  /** Complete every attempt still running. */
  completeAll(result: FakeAgentResult = {}): void {
    for (const agent of this.agents.values()) {
      if (agent.status === "running") this.complete(agent.requestId, result);
    }
  }

  /** Hold `launch` for this request id (the process "crashes" while launch is in flight). */
  blockLaunch(requestId: string): void {
    if (!this.#gates.has(requestId)) this.#gates.set(requestId, gate());
  }

  /**
   * Refuse the next `times` (default 1) `launch()` calls for this request id with `code`, then
   * behave normally (adopt-or-create). Models a transiently unreachable executor, which
   * `blockLaunch` cannot: that one models the crash window instead.
   */
  failLaunch(requestId: string, code: ArgosErrorCode, times = 1): void {
    this.#launchFailures.set(requestId, { code, remaining: times });
  }

  /**
   * Refuse the next `times` (default 1) `launch()` calls for this request id with `code` **after**
   * creating the agent, then adopt on the next call. Models the herdr-core shape: `terminal.run`
   * created the terminal and the prompt delivery failed afterwards, so a blind re-create would
   * leak a terminal. `failLaunch` stays before the create (the request never reached the
   * substrate) — the two are deliberately distinct.
   */
  failLaunchAfterCreate(requestId: string, code: ArgosErrorCode, times = 1): void {
    this.#launchFailuresAfterCreate.set(requestId, { code, remaining: times });
  }

  /** Release a blocked launch (a later launch for the same id then adopts and returns). */
  releaseLaunch(requestId: string): void {
    this.#gates.get(requestId)?.release();
    this.#gates.delete(requestId);
  }

  /**
   * Script the next status polls of one attempt, in order. Each entry is either `"running"` (the
   * observation that proves a continue landed) or a result that finishes the attempt — including
   * `{ errorCode: "step_failed", continueReason: "outage" }` for a provider outage.
   */
  scriptStatus(requestId: string, script: readonly FakePoll[]): void {
    const agent = this.agents.get(requestId);
    if (agent === undefined) throw new Error(`FakeExecutor: unknown requestId ${requestId}`);
    agent.script = [...script];
  }

  /** Refuse the next `times` (default 1) `continue()` calls for this id with `code` (FR23). */
  failContinue(requestId: string, code: ArgosErrorCode, times = 1): void {
    this.#continueFailures.set(requestId, { code, remaining: times });
  }

  /** Hold `continue()` for this id (the process "crashes" between the commit and the send). */
  blockContinue(requestId: string): void {
    if (!this.#continueGates.has(requestId)) this.#continueGates.set(requestId, gate());
  }

  /** Release a blocked continue (the send then returns normally). */
  releaseContinue(requestId: string): void {
    this.#continueGates.get(requestId)?.release();
    this.#continueGates.delete(requestId);
  }

  /** Request ids of one step, in call order. */
  callsForStep(stepId: string): string[] {
    return [...this.agents.values()]
      .filter((agent) => agent.stepId === stepId)
      .map((agent) => agent.requestId);
  }

  /** Agent creations per step id. */
  creationsByStep(): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const agent of this.agents.values()) {
      counts[agent.stepId] = (counts[agent.stepId] ?? 0) + 1;
    }
    return counts;
  }

  /** Attempts that exist, per step id. */
  attemptsByStep(): Record<string, number[]> {
    const attempts: Record<string, number[]> = {};
    for (const agent of this.agents.values()) {
      const list = attempts[agent.stepId] ?? [];
      list.push(agent.attempt);
      attempts[agent.stepId] = list.sort((left, right) => left - right);
    }
    return attempts;
  }

  /** The single agent of a step; throws when a step created zero or several. */
  agentForStep(stepId: string): FakeAgent {
    const agents = [...this.agents.values()].filter((agent) => agent.stepId === stepId);
    if (agents.length !== 1) {
      throw new Error(`FakeExecutor: step ${stepId} has ${agents.length} agents, expected 1`);
    }
    return agents[0] as FakeAgent;
  }

  /** Every agent of a step, in attempt order. */
  agentsForStep(stepId: string): FakeAgent[] {
    return [...this.agents.values()]
      .filter((agent) => agent.stepId === stepId)
      .sort((left, right) => left.attempt - right.attempt);
  }

  /** The newest attempt of a step, when one was launched. */
  latestAgentForStep(stepId: string): FakeAgent | undefined {
    return this.agentsForStep(stepId).at(-1);
  }
}
