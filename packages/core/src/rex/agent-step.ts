/**
 * The `rex` `StepExecutor` (FR13–FR19).
 *
 * `argos.step` consumes this through the durable `StepExecutor` port (`durable/context.ts`), so the
 * durable layer never imports a Rex client and every test drives the in-memory port from
 * `test/fakes/rex.ts`. Rex is a **terminal host**: a step is one detached terminal running an agent
 * definition's argv, and everything the adapter does is derive Argos' vocabulary from what Rex
 * reports.
 *
 * Behaviour, in the order a step experiences it:
 *
 * 1. **launch** (FR13–FR15) — resolve the step's `rex/<agent>` target to an installed definition,
 *    adopt a block an earlier lifetime created for this attempt, otherwise create one detached
 *    terminal: `session.new_block` with flavor `com.superlogical.terminal.shell` and
 *    `options = { shell: "", command: argv, cwd, exit: { on_completion: false }, initial_input? }`.
 *    `shell` is the **empty string**, never `"none"` (measured: `"none"` loses the exit code and
 *    prints a login banner), and `exit.on_completion: false` keeps a finished terminal readable for
 *    the status poll. `idempotency_key` is sent as defence in depth and never relied on.
 * 2. **adoption** (FR14) — `session.list` → `session.attach` → `session.list_blocks`, matching
 *    exactly one label. Zero matches creates; two is `launch_uncertain` naming both; a scan that
 *    cannot run is `launch_uncertain`, never a blind create. A block whose label matches but whose
 *    cwd/argv differ is adopted anyway, with the mismatch named in the next poll's `detail`.
 * 3. **status** (FR16) — exactly two calls per tick: `…terminal.program_status` and
 *    `…terminal.process`. `working`/`idle`/an unknown word keeps the step running; `blocked` is
 *    `running` with a `blocked: <msg>` detail (never a gate, never a silent success); `done`/
 *    `error`, or a `last_exit`, settles the attempt. A step that declares `outputs` reads the
 *    screen **once** at settle (`…terminal.format`) and parses it with the shared fenced-JSON
 *    parser, so a schema-invalid result is `invalid_output` and `argos.step`'s existing retry runs.
 * 4. **collect** (FR17/FR19) — `block.close` exactly once, plus the default outcome for a step that
 *    declares outcomes but no outputs. No usage/cost: Rex reports no provider counters, so `usage`
 *    stays absent (the `hc` rule) and is never estimated.
 * 5. **handover** (FR18) — a lost block (`not_found`/`method_not_found`) gets exactly one relaunch
 *    with a **new** label (`argos/handover` in the detail), then `agent_missing`.
 *
 * Session strategy (FR18): one lazily created, reused session labelled `argos`, shared by every
 * attempt of every run this executor instance serves. It is created only when `session.list` has
 * none, never destroyed — Rex restores sessions, and an operator's session must never be touched —
 * and a `session_not_found` on a reused session re-creates it and retries that one call. The state
 * lives on the executor instance, never in a checkpoint: an `argos.step` checkpoint holds only the
 * block id its `launch` returned.
 *
 * Privacy: no prompt, screen text, or transcript reaches a `detail`, an `ArgosError` message, a
 * checkpoint, or a log. Only the target, a block id, an exit code, and Rex's own status message
 * travel. The prompt goes into `options.initial_input` and nowhere else.
 */

import type {
  AgentLaunch,
  AgentStatusInput,
  CollectInput,
  CollectResult,
  LaunchInput,
  StepAgentContext,
  StepAgentStatus,
  StepExecutor,
} from "../durable/context.js";
import { ArgosError, isArgosError } from "../errors.js";
import {
  buildStepOutputSchema,
  parseStepResult,
  type StepOutputSchema,
} from "../executor/output.js";
import { rexTargetOf, type RexAgentCatalog, type RexAgentDefinition } from "./catalog.js";
import {
  REX_TERMINAL_FLAVOR,
  isRexCallError,
  isRexTransportError,
  isRexUnavailableError,
  rexFailureCode,
  type RexBlock,
  type RexBlockOptions,
  type RexPort,
  type RexProcess,
  type RexProgramStatus,
  type RexProgramStatusRecord,
} from "./port.js";

/** Longest detail one status/collect may carry (a checkpoint note, never screen text). */
const DETAIL_TEXT_LIMIT = 500;

/** The reused session's label: the marker that makes an `argos` session adoptable (FR18). */
export const REX_SESSION_LABEL = "argos";

/** Label segments: `argos-<runId 12>-<stepId 24>-<attempt>-<request digest 12 hex>` (FR14). */
const LABEL_RUN_LIMIT = 12;
const LABEL_STEP_LIMIT = 24;
const LABEL_DIGEST_LIMIT = 12;

/** The bounded detail of a settled terminal whose screen could not be read (FR17). */
const COULD_NOT_READ_DETAIL = "could not read the terminal result";

/**
 * A block that is gone. `session_not_found` is **not** in this set: it is the session-reuse path
 * (`withSession`), and only `not_found`/`method_not_found` mean the block itself was lost (FR18).
 */
const LOST_BLOCK_CODES: ReadonlySet<string> = new Set<string>(["not_found", "method_not_found"]);

const DEFAULT_HANDOVER_NOTE =
  "Your previous terminal was lost. A new terminal has been started for you in the same working " +
  "directory. Continue the same task from the current workspace state; do not restart work that is " +
  "already done.";

export interface RexStepExecutorOptions {
  readonly port: RexPort;
  /**
   * The `$ARGOS_HOME/rex/agents` catalog (FR9). Absent means "no agents installed": every launch is
   * refused with `model_unavailable` instead of guessing an argv.
   */
  readonly catalog?: RexAgentCatalog;
  /** The session label; `argos` unless a caller needs a second, isolated roster. */
  readonly sessionLabel?: string;
  /** Extra instruction appended to the prompt of a handover relaunch (FR18). */
  readonly handoverNote?: string;
}

const DEFAULT_CATALOG: RexAgentCatalog = { agentFor: () => undefined };

// ------------------------------------------------------------------ pure helpers

/** Bound one note so a checkpoint field cannot grow with a program's output. */
function bounded(text: string): string {
  const trimmed = text.trim();
  return trimmed.length <= DETAIL_TEXT_LIMIT
    ? trimmed
    : `${trimmed.slice(0, DETAIL_TEXT_LIMIT - 1)}…`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The stable Argos code for a port-level throw (Rex's own message never reaches it, FR7). */
function toArgosError(error: unknown, target: string | undefined): ArgosError {
  if (isArgosError(error)) return error;
  const code = rexFailureCode(error, "step_failed");
  const scope = target === undefined ? "rex terminal" : `rex target ${target}`;
  return new ArgosError(
    code,
    `${scope}: ${errorMessage(error)}`,
    error instanceof Error ? { cause: error } : {},
  );
}

/** True for a failure the step should park on (the substrate is down), not fail an attempt for. */
function isTransient(error: unknown): boolean {
  return isRexTransportError(error) || isRexUnavailableError(error);
}

/** Two FNV-1a 32-bit passes with different bases: 64 bits over the request id, as hex. */
function fnv1a32(text: string, basis: number): string {
  let hash = basis >>> 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    hash = Math.imul(hash ^ (code & 0xff), 0x0100_0193) >>> 0;
    hash = Math.imul(hash ^ ((code >>> 8) & 0xff), 0x0100_0193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function requestDigest(seed: string): string {
  return `${fnv1a32(seed, 0x811c_9dc5)}${fnv1a32(seed, 0x7f4a_7c15)}`.slice(0, LABEL_DIGEST_LIMIT);
}

function truncate(value: string, limit: number): string {
  return value.length <= limit ? value : value.slice(0, limit);
}

/**
 * FR14: the one label `launch` and adoption both compute —
 * `argos-<runId 12>-<stepId 24>-<attempt>-<request digest 12 hex>` (longest 62 characters, well
 * inside Rex' 128), read left to right in a session listing.
 *
 * The digest is over the full request id (`argos:<runId>:<stepId>:<attempt>`), so it is what makes
 * two attempts distinct: truncating the run id keeps the label readable, and the digest carries the
 * uniqueness the label needs. A handover relaunch salts the digest (`#handover`), so the
 * replacement block can never be mistaken for the one it replaces.
 */
export function rexBlockLabel(
  input: { readonly requestId: string; readonly runId: string; readonly stepId: string; readonly attempt: number },
  handover = false,
): string {
  const digest = requestDigest(handover ? `${input.requestId}#handover` : input.requestId);
  return [
    "argos",
    truncate(input.runId, LABEL_RUN_LIMIT),
    truncate(input.stepId, LABEL_STEP_LIMIT),
    String(input.attempt),
    digest,
  ].join("-");
}

/**
 * FR16: the record to read when the server sends several — the **root** record (`id === null`).
 * Child records are per subprocess (`build/test`), and a program's own state is the root's.
 */
function rootRecord(records: readonly RexProgramStatusRecord[]): RexProgramStatusRecord | undefined {
  return records.find((record) => record.id === null) ?? records[0];
}

/** FR16/FR17: the ending of the program, as a bounded detail (`exit code 3`, `signaled`). */
function endingOf(process: RexProcess): { readonly failed: boolean; readonly detail?: string } {
  const exit = process.last_exit;
  if (exit === null) return { failed: false };
  if (exit.error !== null && exit.error.length > 0) {
    return { failed: true, detail: bounded(`exit failed: ${exit.error}`) };
  }
  return { failed: exit.exit_code !== 0, detail: `exit code ${exit.exit_code}` };
}

// ------------------------------------------------------------------ executor

/** The per-instance session state (never in a checkpoint, FR18). */
interface SessionState {
  readonly id: string;
  /** True when this adapter created it — the only session it may ever destroy. */
  readonly created: boolean;
}

export function createRexStepExecutor(options: RexStepExecutorOptions): StepExecutor {
  const { port } = options;
  const catalog = options.catalog ?? DEFAULT_CATALOG;
  const sessionLabel = options.sessionLabel ?? REX_SESSION_LABEL;
  const handoverNote = options.handoverNote ?? DEFAULT_HANDOVER_NOTE;

  /** The lazily created, reused `argos` session — this instance's only durable-ish state. */
  let session: SessionState | undefined;
  /**
   * One bounded note per adopted block, delivered on its next poll: an adoption happened during
   * `launch`, whose return shape (`AgentLaunch`) has nowhere to carry a `detail`.
   */
  const adoptionNotes = new Map<string, string>();

  // ---------------------------------------------------------------- session (FR18)

  async function ensureSession(): Promise<SessionState> {
    if (session !== undefined) return session;
    const listed = await port.listSessions();
    const found = listed.find((candidate) => candidate.label === sessionLabel);
    if (found !== undefined) {
      session = { id: found.session_id, created: false };
      return session;
    }
    const created = await port.createSession({ label: sessionLabel });
    session = { id: created.session_id, created: true };
    return session;
  }

  /**
   * Run one session-scoped call. A `session_not_found` means the session this adapter held is gone
   * (a Rex restart, or an operator removing it): forget it, re-create or re-adopt one, and retry
   * that **one** call. The blocks of the old session are gone with it, which the caller's lost-block
   * path then handles — this adapter never destroys a session, its own included, because Rex keeps
   * the session for the operator and the next run reuses it.
   */
  async function withSession<T>(call: (sessionId: string) => Promise<T>): Promise<T> {
    const current = await ensureSession();
    try {
      return await call(current.id);
    } catch (error) {
      if (!isRexCallError(error) || error.rexCode !== "session_not_found") throw error;
      if (session?.id === current.id) session = undefined;
      const next = await ensureSession();
      return call(next.id);
    }
  }

  // ---------------------------------------------------------------- prompts

  /**
   * FR17: Rex has no schema channel, so a step that declares `outputs` gets the one instruction the
   * fenced-JSON fallback needs — and nothing else. A step that declares `outcomes` without `outputs`
   * gets no instruction: `parseStepResult` refuses plain text in that case, so it settles on the
   * exit code (the same rule `hc` applies).
   */
  function outputInstruction(compiled: StepOutputSchema): string | undefined {
    if (!compiled.hasOutputs) return undefined;
    const keys = compiled.outputs.map((output) => `"${output.name}"`);
    if (compiled.outcomes.length > 0) keys.push('"outcome"');
    const outcomeRule =
      compiled.outcomes.length > 0
        ? ` The "outcome" value must be one of ${compiled.outcomes.map((name) => `"${name}"`).join(", ")}.`
        : "";
    return (
      "When you are finished, end your reply with exactly one fenced ```json block containing a " +
      `JSON object with the keys ${keys.join(", ")} and no others.${outcomeRule} ` +
      "Do not add a second fenced block."
    );
  }

  /** The only template variable the adapter owns, then the handover note, then the JSON rule. */
  function promptFor(input: StepAgentContext, handover: boolean): string {
    const parts: string[] = [];
    const base =
      input.feedback === undefined
        ? (input.prompt ?? "")
        : (input.prompt ?? "").replace(/\{\{\s*feedback\s*\}\}/g, input.feedback);
    if (base.trim().length > 0) parts.push(base);
    if (handover) parts.push(handoverNote);
    const instruction = outputInstruction(
      buildStepOutputSchema({ outputs: input.outputDefs, outcomes: input.outcomes }),
    );
    if (instruction !== undefined) parts.push(instruction);
    return parts.join("\n\n");
  }

  // ---------------------------------------------------------------- targets (FR9)

  /** Canonical agent candidates of the step, in preference order (alias providers normalized). */
  function agentCandidates(input: StepAgentContext): string[] {
    const ordered = [
      ...(input.target === undefined ? [] : [input.target]),
      ...(input.targets ?? []),
    ];
    const candidates: string[] = [];
    for (const target of ordered) {
      const canonical = rexTargetOf(target);
      if (canonical !== undefined && !candidates.includes(canonical)) candidates.push(canonical);
    }
    return candidates;
  }

  /** FR9: the first candidate the operator actually installed. */
  function resolveAgent(input: StepAgentContext): RexAgentDefinition {
    const candidates = agentCandidates(input);
    for (const candidate of candidates) {
      const agent = catalog.agentFor(candidate);
      if (agent !== undefined) return agent;
    }
    throw new ArgosError(
      "model_unavailable",
      candidates.length === 0
        ? `step ${input.stepId}: rex needs an agent target of the form { provider: rex, model: <agent> }`
        : `step ${input.stepId}: none of ${candidates.join(", ")} is installed in ` +
            "$ARGOS_HOME/rex/agents; install it with `argos rex agents add`",
    );
  }

  // ---------------------------------------------------------------- adoption (FR14)

  /**
   * FR14: the scan runs **before every create**. A Rex answer that refuses it (`refused`,
   * `conflict`, …) is `launch_uncertain` — never a blind create; a transport failure stays
   * `executor_unreachable`, which `argos.step` parks and retries with the same request id.
   */
  async function scan(input: StepAgentContext, label: string): Promise<RexBlock | undefined> {
    let blocks: RexBlock[];
    try {
      // `session.list` → `session.attach` → `session.list_blocks`, on the reused session; a lost
      // session is re-created (or re-adopted) and the scan retried once (FR18).
      blocks = await withSession(async (sessionId) => {
        await port.attach(sessionId);
        return port.listBlocks(sessionId);
      });
    } catch (error) {
      if (isTransient(error) || isArgosError(error)) throw toArgosError(error, input.target);
      const code = isRexCallError(error) ? error.rexCode : "error";
      throw new ArgosError(
        "launch_uncertain",
        `step ${input.stepId} attempt ${input.attempt}: could not scan rex sessions for the ` +
          `label ${label} (${code}); reconcile the terminals manually instead of risking a duplicate`,
        error instanceof Error ? { cause: error } : {},
      );
    }
    const matches = blocks.filter((block) => block.label === label);
    if (matches.length > 1) {
      throw new ArgosError(
        "launch_uncertain",
        `step ${input.stepId} attempt ${input.attempt}: ${matches.length} rex blocks carry the ` +
          `label ${label} (${matches.map((block) => block.block_id).join(", ")}); reconcile them ` +
          "manually instead of risking a third",
      );
    }
    return matches[0];
  }

  /**
   * FR14: adopt the block, but first note how it differs from the definition — Rex has no label
   * map, so the only evidence is the process it reports. The mismatch is a diagnostic, never a
   * refusal: the block is the attempt's block, whatever its argv says.
   */
  async function adopt(
    input: StepAgentContext,
    agent: RexAgentDefinition,
    label: string,
  ): Promise<AgentLaunch | undefined> {
    const block = await scan(input, label);
    if (block === undefined) return undefined;
    const note = await mismatchDetail(input, agent, block);
    if (note !== undefined) adoptionNotes.set(block.block_id, note);
    return { agentId: block.block_id, target: agent.target };
  }

  async function mismatchDetail(
    input: StepAgentContext,
    agent: RexAgentDefinition,
    block: RexBlock,
  ): Promise<string | undefined> {
    let running: RexProcess;
    try {
      running = await withSession((sessionId) => port.process(sessionId, block.block_id));
    } catch {
      return undefined;
    }
    const foreground = running.foreground;
    if (foreground === null) return undefined;
    const differences: string[] = [];
    const cwd = agent.cwd ?? input.cwd;
    if (foreground.cwd !== null && foreground.cwd !== cwd) differences.push(`cwd ${foreground.cwd}`);
    if (foreground.argv0 !== null && foreground.argv0 !== agent.argv[0]) {
      differences.push(`argv[0] ${foreground.argv0}`);
    }
    return differences.length === 0
      ? undefined
      : bounded(
          `adopted rex block ${block.block_id} with a different ${differences.join(" and ")}`,
        );
  }

  // ---------------------------------------------------------------- create (FR13)

  /**
   * FR13: one detached terminal running the definition's argv. `shell: ""` runs the program the way
   * the operator's login environment does; `exit.on_completion: false` keeps a finished terminal
   * readable for the settle poll. `initial_input` is the terminal-mode delivery (FR11) — file mode
   * writes a prompt file instead, which is Phase 5's work, so a `file` agent gets no argv tail yet.
   */
  async function create(
    input: StepAgentContext,
    agent: RexAgentDefinition,
    label: string,
    handover: boolean,
  ): Promise<AgentLaunch> {
    const prompt = promptFor(input, handover);
    const blockOptions: RexBlockOptions = {
      shell: "",
      command: [...agent.argv],
      cwd: agent.cwd ?? input.cwd,
      exit: { on_completion: false },
      ...(agent.input === "terminal" && prompt.length > 0 ? { initial_input: prompt } : {}),
    };
    let blockId: string | null;
    try {
      const created = await withSession((sessionId) =>
        port.newBlock({
          session_id: sessionId,
          flavor: REX_TERMINAL_FLAVOR,
          label,
          options: blockOptions,
          // FR15: defence in depth only — measured as a no-op on preview.25, never relied on.
          idempotency_key: input.requestId,
        }),
      );
      blockId = created.block_id;
    } catch (error) {
      throw toArgosError(error, input.target);
    }
    if (blockId === null) {
      throw new ArgosError(
        "launch_uncertain",
        `step ${input.stepId} attempt ${input.attempt}: rex created a block for the label ${label} ` +
          "but returned no block id; reconcile the terminals manually",
      );
    }
    return { agentId: blockId, target: agent.target };
  }

  async function launch(input: LaunchInput): Promise<AgentLaunch> {
    const agent = resolveAgent(input);
    const adopted = await adopt(input, agent, rexBlockLabel(input));
    if (adopted !== undefined) return adopted;
    return create(input, agent, rexBlockLabel(input), false);
  }

  // ---------------------------------------------------------------- status (FR16/FR17)

  /**
   * FR18: a lost block gets exactly one relaunch with a new label; a second loss is
   * `agent_missing`. The relaunch's own label is scanned first, so a restart between "the
   * replacement was created" and "the checkpoint learned its id" adopts instead of creating again.
   */
  async function handover(input: AgentStatusInput): Promise<StepAgentStatus> {
    const agent = resolveAgent(input);
    const label = rexBlockLabel(input, true);
    const adopted = await adopt(input, agent, label);
    if (adopted !== undefined) {
      return {
        state: "running",
        agentId: adopted.agentId,
        handover: true,
        ...(adopted.target === undefined ? {} : { target: adopted.target }),
        detail: bounded(`rex block ${input.agentId} was lost; adopted its replacement (argos/handover)`),
      };
    }
    if (input.handoverAttempted === true) {
      return {
        state: "done",
        errorCode: "agent_missing",
        feedback: `rex block ${input.agentId} is unknown after one handover relaunch (argos/handover)`,
      };
    }
    const created = await create(input, agent, label, true);
    return {
      state: "running",
      agentId: created.agentId,
      handover: true,
      ...(created.target === undefined ? {} : { target: created.target }),
      detail: bounded(`rex block ${input.agentId} was lost; relaunched once (argos/handover)`),
    };
  }

  /** FR17: read the screen once at settle and parse the one fenced JSON block. */
  async function screenResult(
    input: AgentStatusInput,
    note: string | undefined,
  ): Promise<StepAgentStatus> {
    const withNote = (status: StepAgentStatus): StepAgentStatus =>
      note === undefined
        ? status
        : { ...status, detail: bounded([status.detail, note].filter(Boolean).join("; ")) };
    let content: string;
    try {
      const read = await withSession((sessionId) =>
        port.format(sessionId, input.agentId, { format: "text", trim: true }),
      );
      content = read.content;
    } catch (error) {
      // The block is finished, so parking would only run the step into its deadline.
      return withNote({ state: "done", errorCode: "step_failed", detail: COULD_NOT_READ_DETAIL });
    }
    const compiled = buildStepOutputSchema({
      outputs: input.outputDefs,
      outcomes: input.outcomes,
    });
    const validation = parseStepResult(compiled, { text: content });
    if (!validation.ok) {
      // The parser's reason names keys and types, never the screen; `feedback` is the retry note.
      return withNote({ state: "done", errorCode: "invalid_output", feedback: bounded(validation.error) });
    }
    return withNote({
      state: "done",
      outputs: validation.outputs,
      ...(validation.outcome === undefined ? {} : { outcome: validation.outcome }),
    });
  }

  async function status(input: AgentStatusInput): Promise<StepAgentStatus> {
    const note = adoptionNotes.get(input.agentId);
    if (note !== undefined) adoptionNotes.delete(input.agentId);
    let program: RexProgramStatus;
    let running: RexProcess;
    try {
      // FR16: exactly two calls per tick.
      program = await withSession((sessionId) => port.programStatus(sessionId, input.agentId));
      running = await withSession((sessionId) => port.process(sessionId, input.agentId));
    } catch (error) {
      if (isRexCallError(error) && LOST_BLOCK_CODES.has(error.rexCode)) return handover(input);
      // A transport failure reaches `argos.step` as `executor_unreachable`, which parks the step
      // until the deadline instead of failing it (FR7).
      throw toArgosError(error, input.target);
    }

    const root = rootRecord(program.records);
    const state = root?.state.trim().toLowerCase();
    const ending = endingOf(running);
    // A program that exited settles even without an OSC 7501 report (FR16); a state that says it
    // finished settles a program Rex has no `last_exit` for yet.
    const settled = running.last_exit !== null || state === "done" || state === "error";
    if (!settled) {
      const blocked = state === "blocked";
      const message = root?.msg?.trim() ?? "";
      const detail =
        note ??
        (blocked ? bounded(message.length === 0 ? "blocked" : `blocked: ${message}`) : undefined);
      return detail === undefined ? { state: "running" } : { state: "running", detail };
    }

    const failed = ending.failed || (running.last_exit === null && state === "error");
    if (failed) {
      const message = root?.msg?.trim() ?? "";
      const reason =
        ending.detail ??
        (message.length > 0 ? bounded(`program error: ${message}`) : "the program reported an error");
      return {
        state: "done",
        errorCode: "step_failed",
        detail: bounded([reason, note].filter(Boolean).join("; ")),
      };
    }

    const compiled = buildStepOutputSchema({
      outputs: input.outputDefs,
      outcomes: input.outcomes,
    });
    // A step with declared outputs reads the screen once; one without settles here and `collect`
    // supplies the default outcome (the `hc` split).
    if (compiled.hasOutputs) return screenResult(input, note);

    const detail = note ?? ending.detail;
    return detail === undefined ? { state: "done" } : { state: "done", detail };
  }

  // ---------------------------------------------------------------- collect (FR17/FR18/FR19)

  /** The outcome of a successful step whose result carries none: `success`, else the first. */
  function defaultOutcome(input: CollectInput): string | undefined {
    if (input.outcomes.includes("success")) return "success";
    return input.outcomes[0];
  }

  /**
   * FR18: one `block.close` per settled attempt, best effort — a lost, already-closed, or
   * unreachable block never fails a step, and the session is never destroyed.
   */
  async function closeBlock(agentId: string): Promise<void> {
    try {
      await withSession((sessionId) => port.closeBlock(sessionId, agentId));
    } catch {
      // Cleanup is best effort: the block may be gone with its session, or Rex may be restarting.
    }
  }

  async function collect(input: CollectInput): Promise<CollectResult> {
    await closeBlock(input.agentId);
    const status = input.status;
    if (status.state !== "done") return {};
    // The task already decided this attempt failed (`step_timeout`, an exhausted handover, an
    // `invalid_output` the poll reported): keep its code.
    if (status.errorCode !== undefined) return {};
    const compiled = buildStepOutputSchema({
      outputs: input.outputDefs,
      outcomes: input.outcomes,
    });
    // A declared-outputs step was decided on the poll (outputs, outcome, or `invalid_output`).
    if (compiled.hasOutputs) return {};
    // FR19: no usage, ever — Rex reports no provider counters and nothing may be estimated.
    const outcome = defaultOutcome(input);
    return outcome === undefined ? {} : { outcome };
  }

  return { launch, status, collect };
}
