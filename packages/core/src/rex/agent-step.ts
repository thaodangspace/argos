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
 * 2. **prompt delivery** (FR11) — two modes, chosen by the agent definition, behind one
 *    `deliverPrompt()`:
 *    - `terminal` puts the rendered prompt in `options.initial_input` **byte-identical** (no
 *      newline, no marker). A block whose delivery this lifetime cannot prove — an adopted block,
 *      i.e. one an earlier lifetime created — gets exactly one
 *      `com.superlogical.terminal.write`, on the first poll where the program reports `idle`, or on
 *      the first poll after a two-poll idle grace when it never reports `idle`. A settled program
 *      is never written to. The bookkeeping is an in-memory `Map`, never a checkpoint field, so the
 *      fact comes from the program's own report exactly as `hc`'s `turn === 0` does — and, because
 *      Rex reports no delivery counter, an adopted block that is still `idle` *is* written to once
 *      (recorded honestly in `docs/rex.md`).
 *    - `file` writes the prompt to `<home>/rex/prompts/<runId>.<stepId>.<attempt>.txt` (`0600` in a
 *      `0700` directory), appends `promptArg` and that path to the argv, names the path (never the
 *      text) in the attempt `detail`, and removes the file at `collect`. A launch sweeps files
 *      older than 24 h first, which is what eventually removes one whose attempt was cancelled
 *      before `collect`.
 * 3. **adoption** (FR14) — `session.list` → `session.attach` → `session.list_blocks`, matching
 *    exactly one label. Zero matches creates; two is `launch_uncertain` naming both; a scan that
 *    cannot run is `launch_uncertain`, never a blind create. A block whose label matches but whose
 *    cwd/argv differ is adopted anyway, with the mismatch named in the next poll's `detail`.
 * 4. **status** (FR16) — exactly two calls per tick: `…terminal.program_status` and
 *    `…terminal.process`. `working`/`idle`/an unknown word keeps the step running; `blocked` is
 *    `running` with a `blocked: <msg>` detail (never a gate, never a silent success); `done`/
 *    `error`, or a `last_exit`, settles the attempt. A step that declares `outputs` reads the
 *    screen **once** at settle (`…terminal.format`) and parses it with the shared fenced-JSON
 *    parser, so a schema-invalid result is `invalid_output` and `argos.step`'s existing retry runs.
 * 5. **collect** (FR17/FR19) — `block.close` exactly once, the prompt file removed, plus the
 *    default outcome for a step that declares outcomes but no outputs. No usage/cost: Rex reports
 *    no provider counters, so `usage` stays absent (the `hc` rule) and is never estimated.
 * 6. **handover** (FR18) — a lost block (`not_found`/`method_not_found`) gets exactly one relaunch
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
 * checkpoint, or a log. Only the target, a block id, an exit code, Rex's own status message, and a
 * prompt file's **path** travel. The prompt goes into `options.initial_input`, one
 * `com.superlogical.terminal.write`, or the prompt file's bytes and nowhere else.
 */

import {
  chmodSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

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

/** `<home>/rex/prompts` — the private directory a `file`-mode prompt is written to (FR11). */
export const REX_PROMPTS_DIR = join("rex", "prompts");

/** Longest accepted run-id/step-id component of a prompt file name (a slug, bounded here). */
const PROMPT_NAME_LIMIT = 64;

/**
 * Age after which a prompt file is garbage: its attempt never reached `collect` (a crash, or a run
 * cancelled while the step was live). The next launch removes it (FR11).
 */
const PROMPT_FILE_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * The idle grace of the terminal-mode fallback write (FR11): the polls a block with unproven
 * delivery waits for its program to report `idle` before the write happens anyway.
 *
 * Two polls is roughly one program boot at the default 3 s `pollMs`, and the write then lands on
 * the third poll (~9 s), far inside any step timeout. A grace exists at all because
 * `com.superlogical.terminal.write` has **no** `if: idle` guard (measured on preview.25), so the
 * only protection against typing into a program that is still starting is waiting for its report.
 */
const PROMPT_IDLE_GRACE_POLLS = 2;

/** Distinguishes two temporary prompt files written in the same millisecond by one process. */
let promptTmpCounter = 0;

/**
 * The marker of the temp sibling `writePromptFile` renames into place. The sweep matches it as well
 * as `.txt`: a process killed between the write and the rename leaves one of these behind, and it
 * holds a prompt, so a plain `.txt` filter would never collect it.
 */
const PROMPT_TMP_MARKER = ".argos-tmp-";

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
  /**
   * `$ARGOS_HOME`. Required only by a `file`-mode agent, whose prompt is written to
   * `<home>/rex/prompts/` (FR11): without it such a step is refused with `step_failed` instead of
   * being started with no prompt at all. `argos serve` always passes its home.
   */
  readonly home?: string;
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

/**
 * What this executor lifetime knows about one block's prompt delivery (FR11).
 *
 * - `sent` — this lifetime put the prompt in `options.initial_input` at creation; Rex accepted it
 *   in the same call, so there is nothing left to do and **no** write ever happens.
 * - `none` — nothing to type (an empty prompt, a `file`-mode agent, or a program that already
 *   settled).
 * - `written` — the fallback write went out once.
 * - `pending` — the block was **adopted** (an earlier lifetime created it, so whether it carried
 *   `initial_input` is unknowable) and has not been written to; `polls` counts its polls.
 */
type PromptDelivery =
  | { readonly state: "sent" }
  | { readonly state: "none" }
  | { readonly state: "written" }
  | { readonly state: "pending"; readonly polls: number };

/**
 * FR11: the prompt file name of one attempt — `<runId>.<stepId>.<attempt>.txt`, with each component
 * reduced to a safe slug so a hostile step id can never escape the directory.
 */
function promptFileName(input: StepAgentContext): string {
  const component = (value: string): string =>
    value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, PROMPT_NAME_LIMIT);
  return `${component(input.runId)}.${component(input.stepId)}.${input.attempt}.txt`;
}

/** The one join used for every multi-part `detail`: bounded, `; `-separated, empty when empty. */
function joinNotes(...notes: readonly (string | undefined)[]): string | undefined {
  const parts = notes.filter((note): note is string => note !== undefined && note.length > 0);
  return parts.length === 0 ? undefined : bounded(parts.join("; "));
}

export function createRexStepExecutor(options: RexStepExecutorOptions): StepExecutor {
  const { port } = options;
  const catalog = options.catalog ?? DEFAULT_CATALOG;
  const sessionLabel = options.sessionLabel ?? REX_SESSION_LABEL;
  const handoverNote = options.handoverNote ?? DEFAULT_HANDOVER_NOTE;
  const home = options.home;

  /** The lazily created, reused `argos` session — this instance's only durable-ish state. */
  let session: SessionState | undefined;
  /**
   * One bounded note per block, delivered on its next poll: an adoption mismatch, or the resolved
   * path of a `file`-mode prompt. Both happen during `launch`, whose return shape (`AgentLaunch`)
   * has nowhere to carry a `detail`.
   */
  const launchNotes = new Map<string, string>();
  /**
   * Prompt delivery per block (FR11). In memory on purpose: a checkpoint field describing what was
   * sent would be a record-shape change, and the program's own report is the only fact Rex offers.
   */
  const deliveries = new Map<string, PromptDelivery>();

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

  /** Read and forget one block's launch note (a note is delivered exactly once). */
  function takeLaunchNote(agentId: string): string | undefined {
    const note = launchNotes.get(agentId);
    if (note !== undefined) launchNotes.delete(agentId);
    return note;
  }

  // ---------------------------------------------------------------- prompt files (FR11)

  /**
   * FR11: `<home>/rex/prompts`, created `0700`. `mkdirSync`'s mode goes through the umask, so the
   * mode is set again explicitly — a prompt file directory must never be group/world readable.
   */
  function promptsDir(): string | undefined {
    if (home === undefined) return undefined;
    const dir = join(home, REX_PROMPTS_DIR);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    return dir;
  }

  /**
   * FR11: best-effort removal of prompt files an earlier attempt left behind — a crash, or a run
   * cancelled while the step was live (a cancelled run never reaches `collect`, so nothing else can
   * remove that file). A failure here never fails a launch: the file is unreadable to anyone but
   * this user and the next launch tries again.
   *
   * An interrupted write leaves `<file>.argos-tmp-<pid>-<n>` behind rather than `<file>`, so both
   * shapes are swept, under the same 24 h TTL.
   */
  function sweepPromptFiles(dir: string): void {
    const cutoff = Date.now() - PROMPT_FILE_TTL_MS;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.endsWith(".txt") && !entry.includes(PROMPT_TMP_MARKER)) continue;
      const path = join(dir, entry);
      try {
        if (statSync(path).mtimeMs < cutoff) rmSync(path, { force: true });
      } catch {
        // Gone, unreadable, or a directory: nothing to sweep either way.
      }
    }
  }

  /**
   * FR11: write the rendered prompt to `<home>/rex/prompts/<runId>.<stepId>.<attempt>.txt` and
   * return its path. Atomic (sibling temp file, then `rename`) so the program never reads a
   * half-written prompt, `0600` by explicit `chmod` for the same umask reason as the directory.
   * A refusal names the agent and the path, never the prompt.
   */
  function writePromptFile(
    input: StepAgentContext,
    agent: RexAgentDefinition,
    prompt: string,
  ): string {
    const dir = (() => {
      try {
        return promptsDir();
      } catch (error) {
        throw new ArgosError(
          "step_failed",
          `step ${input.stepId}: cannot create the rex prompt directory for ${agent.target}: ${errorMessage(error)}`,
          error instanceof Error ? { cause: error } : {},
        );
      }
    })();
    if (dir === undefined) {
      throw new ArgosError(
        "step_failed",
        `step ${input.stepId}: rex agent ${agent.target} takes its prompt from a file, but this ` +
          "executor has no home to write it in (the prompt file lives under $ARGOS_HOME/rex/prompts)",
      );
    }
    sweepPromptFiles(dir);
    const file = join(dir, promptFileName(input));
    const temporary = `${file}${PROMPT_TMP_MARKER}${process.pid}-${promptTmpCounter}`;
    promptTmpCounter += 1;
    try {
      writeFileSync(temporary, prompt, { mode: 0o600 });
      chmodSync(temporary, 0o600);
      renameSync(temporary, file);
    } catch (error) {
      try {
        rmSync(temporary, { force: true });
      } catch {
        // The temp file may never have been created; nothing to clean up.
      }
      throw new ArgosError(
        "step_failed",
        `step ${input.stepId}: cannot write the rex prompt file for ${agent.target} (${file}): ${errorMessage(error)}`,
        error instanceof Error ? { cause: error } : {},
      );
    }
    return file;
  }

  /** FR11: remove this attempt's prompt file. Best effort — cleanup never fails a step. */
  function removePromptFile(input: StepAgentContext): void {
    if (home === undefined) return;
    try {
      rmSync(join(home, REX_PROMPTS_DIR, promptFileName(input)), { force: true });
    } catch {
      // Already gone, or the directory is not there: nothing to remove.
    }
  }

  /**
   * FR11: deliver the prompt of a block whose delivery is unproven — an adopted block, i.e. one an
   * earlier lifetime created. Rex reports no delivery counter (unlike hc's `turn`), so the gate is
   * the program's own report plus one grace:
   *
   * - a block this lifetime created with `initial_input` is `sent` and is **never** written to;
   * - a `file`-mode block, an empty prompt, or a settled program is never written to either;
   * - a `pending` block is written **once**: on the first poll where the program reports `idle`
   *   (`idle` is the program saying it is waiting for input), or on the first poll after
   *   {@link PROMPT_IDLE_GRACE_POLLS} polls when it never reports `idle` at all.
   *
   * Returns the bounded note for that poll's `detail` (never the prompt). A write failure is mapped
   * like every other port call (`executor_unreachable` for a transport failure), so the step parks
   * and the next poll retries — still at most one successful write, because the delivery record is
   * only settled after a write succeeds.
   */
  async function deliverPrompt(
    input: AgentStatusInput,
    state: string | undefined,
    settled: boolean,
  ): Promise<string | undefined> {
    const record = deliveries.get(input.agentId);
    if (record !== undefined && record.state !== "pending") return undefined;
    const agent = resolveAgent(input);
    if (agent.input === "file") {
      deliveries.set(input.agentId, { state: "none" });
      return undefined;
    }
    const prompt = promptFor(input, input.handoverAttempted === true);
    if (prompt.length === 0 || settled) {
      // Nothing to say, or a program that already finished: a write now would only type into a
      // shell prompt (or over a finished program's screen).
      deliveries.set(input.agentId, { state: "none" });
      return undefined;
    }
    const polls = (record?.state === "pending" ? record.polls : 0) + 1;
    if (state !== "idle" && polls <= PROMPT_IDLE_GRACE_POLLS) {
      deliveries.set(input.agentId, { state: "pending", polls });
      return undefined;
    }
    try {
      await withSession((sessionId) => port.write(sessionId, input.agentId, prompt));
    } catch (error) {
      // Mapped exactly like the `programStatus`/`process` calls above (and outside `withSession`, so
      // that call's `session_not_found` recovery still runs): a transport failure reaches `argos.step`
      // as `executor_unreachable`, which parks the step for the next poll. The delivery record is
      // only settled after a successful write, so that poll is still the one permitted write.
      throw toArgosError(error, input.target);
    }
    deliveries.set(input.agentId, { state: "written" });
    return bounded(`typed the prompt into rex block ${input.agentId} (no initial_input)`);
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
    // The block is not one this lifetime created, so whether it carried `initial_input` cannot be
    // known: it is `pending`, and the delivery gate decides from the program's own report (FR11).
    if (!deliveries.has(block.block_id)) {
      deliveries.set(block.block_id, { state: "pending", polls: 0 });
    }
    const note = await mismatchDetail(input, agent, block);
    if (note !== undefined) launchNotes.set(block.block_id, note);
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
   * readable for the settle poll.
   *
   * FR11: `terminal` mode puts the rendered prompt in `options.initial_input` byte-identical and
   * marks the block `sent`, so no fallback write can ever follow; `file` mode writes the prompt
   * file, appends `promptArg` **and the path as its own argv element**, and names the path (never
   * the text) in the next poll's `detail`.
   */
  async function create(
    input: StepAgentContext,
    agent: RexAgentDefinition,
    label: string,
    handover: boolean,
  ): Promise<AgentLaunch> {
    const prompt = promptFor(input, handover);
    const command = [...agent.argv];
    let promptFile: string | undefined;
    if (agent.input === "file") {
      if (agent.promptArg === undefined) {
        // The catalog refuses this definition, so it can only arrive through a hand-built catalog.
        throw new ArgosError(
          "step_failed",
          `step ${input.stepId}: rex agent ${agent.target} has input "file" but no promptArg`,
        );
      }
      promptFile = writePromptFile(input, agent, prompt);
      command.push(agent.promptArg, promptFile);
    }
    const blockOptions: RexBlockOptions = {
      shell: "",
      command,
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
      // The block may exist without our knowing its id; the file of a `file`-mode attempt is left
      // for the next launch's 24 h sweep, exactly like a cancelled run's.
      throw toArgosError(error, input.target);
    }
    if (blockId === null) {
      throw new ArgosError(
        "launch_uncertain",
        `step ${input.stepId} attempt ${input.attempt}: rex created a block for the label ${label} ` +
          "but returned no block id; reconcile the terminals manually",
      );
    }
    deliveries.set(blockId, {
      state: agent.input === "file" || prompt.length === 0 ? "none" : "sent",
    });
    if (promptFile !== undefined) {
      launchNotes.set(blockId, bounded(`prompt file ${promptFile}`));
    }
    return { agentId: blockId, target: agent.target };
  }

  async function launch(input: LaunchInput): Promise<AgentLaunch> {
    // FR11: the sweep runs on **every** launch, whatever the mode, so a prompt file whose attempt
    // never reached `collect` (a crash, a cancelled run) is still removed within a day.
    if (home !== undefined) {
      try {
        sweepPromptFiles(join(home, REX_PROMPTS_DIR));
      } catch {
        // Never fail a launch over housekeeping.
      }
    }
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
    // The block this poll named is gone: its delivery bookkeeping and note go with it.
    deliveries.delete(input.agentId);
    launchNotes.delete(input.agentId);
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
    // FR11: the one fallback write for a block whose delivery this lifetime cannot prove, before
    // the notes are read so a parked poll keeps its notes. It settles a `pending` record first,
    // which is why a finished program never receives a write.
    const deliveryNote = await deliverPrompt(input, state, settled);
    const note = joinNotes(deliveryNote, takeLaunchNote(input.agentId));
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
      const detail = joinNotes(reason, note);
      return {
        state: "done",
        errorCode: "step_failed",
        ...(detail === undefined ? {} : { detail }),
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
    // FR11: the prompt file goes with the attempt, whatever its outcome — success, failure, an
    // `invalid_output` retry, and the `step_timeout` collect all land here. A **cancelled** run
    // never reaches `collect`, so its file is removed by the next launch's 24 h sweep instead.
    removePromptFile(input);
    deliveries.delete(input.agentId);
    launchNotes.delete(input.agentId);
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
