/**
 * The `rex` agent catalog (FR9, FR12).
 *
 * Rex is a terminal host with **no template roster**, so an Argos *agent definition* is what a
 * `rex` target means. The definitions live outside SQLite, exactly like `$ARGOS_HOME/hc/packs`:
 *
 * ```
 * $ARGOS_HOME/rex/agents/<name>.json   =   { "argv": [...], "cwd"?, "input", "promptArg"? }
 * ```
 *
 * and the canonical target is `rex/<name>`, so `agent: { provider: rex, model: claude }` reads the
 * same everywhere every other substrate's target does. Nothing here talks to the server: the
 * catalog is a directory, read once at `argos serve` start (Phase 3) and by
 * `argos rex agents ls` (Phase 4), which is what lets an unknown `rex/<name>` be refused by the
 * durable host's existing `missingTargets` check (`model_unavailable`) before any task exists.
 *
 * Three deliberate properties:
 *
 * - **A malformed file is one error, never a crash.** A hand-edited definition that fails the
 *   schema is reported in {@link RexCatalog.errors} and simply absent from the roster; the rest of
 *   the agents keep working, so a typo cannot keep `argos serve` from starting.
 * - **The name comes from the file name**, never from a field inside the file: the target an
 *   operator writes and the file they edit are the same identifier, and there is no second source
 *   of truth to disagree with.
 * - **The shape is duplicated from `HcCatalog`, not imported.** The three adapters stay
 *   independent (`test/rex/isolation.test.ts`), and the host only ever needs `missingTargets` from
 *   a catalog, so one structural shape is enough for both.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import { z } from "zod";

import type { AgentSettingsIR, PlaybookIR, Scalar, StepIR } from "../playbook/ir.js";

/** The canonical provider id: `rex/<agent>` is what every surface stores and renders (FR9). */
export const REX_PROVIDER = "rex";

/**
 * Providers that mean Rex when they appear in a resolved agent target. `rex-server` and
 * `superlogical` are the spellings an operator reaches for; the target is canonicalized to `rex/`
 * so a record, a log line, and a catalog entry never disagree.
 */
const REX_PROVIDERS: ReadonlySet<string> = new Set<string>([
  REX_PROVIDER,
  "rex-server",
  "superlogical",
]);

/**
 * FR9: the agent name charset — the safe subset hc names use (1–32 of `[a-z0-9-_]`), anchored so a
 * leading `-` cannot be mistaken for a flag by the CLI that writes the file. A file whose base name
 * is outside this set is a per-entry error, never an agent.
 */
export const REX_AGENT_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** The directory under `$ARGOS_HOME` that holds the definitions (FR9/FR10). */
export const REX_AGENTS_DIR = join("rex", "agents");

/**
 * FR11: how the step prompt reaches the program — typed into the terminal (`terminal`, the
 * default), or written to a file whose path is appended to the argv (`file`, which needs
 * `promptArg`). Phase 2 only passes the mode through; the delivery itself is Phase 5's.
 */
export type RexPromptInput = "terminal" | "file";

/** One installed agent definition (FR9), with the target it resolves. */
export interface RexAgentDefinition {
  readonly name: string;
  /** Canonical `rex/<name>`. */
  readonly target: string;
  /** The program and its arguments — never a shell line. */
  readonly argv: readonly string[];
  /** Working directory override; absent means the step's own cwd. */
  readonly cwd?: string;
  readonly input: RexPromptInput;
  /** Appended to the argv in `file` mode (required there). */
  readonly promptArg?: string;
}

/** One definition that could not be read: reported, never fatal (FR9). */
export interface RexCatalogError {
  /** Absolute path of the file (or the directory, when it could not be listed). */
  readonly file: string;
  /** The base name without `.json`, as the operator named it. */
  readonly name: string;
  /** Value-free reason: the failing field path plus the schema issue code. */
  readonly message: string;
}

/** What `agent-step.ts` needs from the catalog: the definition behind a target (FR9). */
export interface RexAgentCatalog {
  /** The definition for a `rex/<name>` target (alias spellings accepted), or `undefined`. */
  agentFor(target: string): RexAgentDefinition | undefined;
}

/**
 * The canonical `rex/<agent>` target of one resolved `provider/model`, or `undefined` when the
 * target belongs to another substrate (the `hcTargetOf` rule: one run uses one substrate).
 */
export function rexTargetOf(target: string): string | undefined {
  const slash = target.indexOf("/");
  if (slash < 0) return undefined;
  const provider = target.slice(0, slash).trim().toLowerCase();
  const agent = target.slice(slash + 1).trim();
  if (!REX_PROVIDERS.has(provider) || agent.length === 0) return undefined;
  return `${REX_PROVIDER}/${agent}`;
}

/** The paired `provider/model` of one resolved agent block. */
function targetOf(agent: Pick<AgentSettingsIR, "provider" | "model">): string {
  return `${agent.provider}/${agent.model}`;
}

/**
 * The ordered candidates of one step: its resolved agent first, then role fallbacks. The same rule
 * as `resolveStepTargets` in `src/paseo/model-catalog.ts`, duplicated on purpose so this adapter
 * imports neither the Paseo one nor the hc one.
 */
function resolveStepTargets(step: StepIR): string[] {
  const targets: string[] = [];
  const primary = step.agent ?? step.role?.agent;
  if (primary !== undefined) targets.push(targetOf(primary));
  for (const fallback of step.fallbacks ?? []) targets.push(targetOf(fallback));
  for (const fallback of step.role?.fallbacks ?? []) targets.push(targetOf(fallback));
  return [...new Set(targets)];
}

/** Render a whole-value `{{ inputs.name }}` / `{{ playbook.inputs.name }}` in an agent target. */
function renderTarget(value: string, inputs: Readonly<Record<string, Scalar>> | undefined): string {
  if (inputs === undefined) return value;
  return value.replace(
    /\{\{\s*(?:playbook\.)?inputs\.([A-Za-z0-9_-]+)\s*\}\}/g,
    (match, name: string) => {
      const resolved = inputs[name];
      return resolved === undefined ? match : String(resolved);
    },
  );
}

/**
 * FR9's file shape, strict: `argv` is the program plus arguments (non-empty, absolute nothing),
 * `cwd` must be absolute when present, `input` is `terminal` (the default) or `file`, and `file`
 * requires the `promptArg` the program accepts.
 *
 * The refinements are deliberately separate so an error names the field it is about.
 */
const RexAgentFileSchema = z
  .strictObject({
    argv: z.array(z.string()).min(1),
    cwd: z.string().min(1).optional(),
    input: z.enum(["terminal", "file"]).optional(),
    promptArg: z.string().min(1).optional(),
  })
  .refine((value) => value.argv[0] !== undefined && value.argv[0].trim().length > 0, {
    path: ["argv"],
    message: "argv[0] must name the program",
  })
  .refine(
    (value) =>
      value.cwd === undefined || (isAbsolute(value.cwd) && !value.cwd.includes("\u0000")),
    { path: ["cwd"], message: "cwd must be an absolute path" },
  )
  .refine((value) => (value.input ?? "terminal") !== "file" || value.promptArg !== undefined, {
    path: ["promptArg"],
    message: "promptArg is required when input is file",
  });

/** Value-free reason for a refused file: the failing field path plus the issue code. */
function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.map((part) => String(part)).join(".");
      return path.length === 0 ? issue.code : `${path}: ${issue.code}`;
    })
    .join("; ");
}

/**
 * FR9/FR12: the `rex/<name>` roster, built from `<home>/rex/agents`.
 *
 * The class structurally satisfies the host's `TargetCatalog` (it has `missingTargets`) without
 * importing it, and `RexAgentCatalog` for the step executor.
 */
export class RexCatalog implements RexAgentCatalog {
  readonly #targets: ReadonlySet<string>;
  readonly #byTarget: ReadonlyMap<string, RexAgentDefinition>;
  readonly #canonical: readonly string[];
  readonly #agents: readonly RexAgentDefinition[];
  readonly #errors: readonly RexCatalogError[];

  private constructor(
    byTarget: ReadonlyMap<string, RexAgentDefinition>,
    errors: readonly RexCatalogError[],
  ) {
    this.#byTarget = byTarget;
    this.#canonical = [...byTarget.keys()].sort();
    this.#targets = new Set(this.#canonical);
    this.#agents = this.#canonical.map((target) => byTarget.get(target) as RexAgentDefinition);
    this.#errors = errors;
  }

  /** An empty catalog: no agent is installed (a host whose home has no `rex/agents`). */
  static empty(): RexCatalog {
    return new RexCatalog(new Map(), []);
  }

  /** Build a catalog from parsed definitions (tests and a future in-memory writer). */
  static fromAgents(
    agents: readonly Omit<RexAgentDefinition, "target">[],
    errors: readonly RexCatalogError[] = [],
  ): RexCatalog {
    const byTarget = new Map<string, RexAgentDefinition>();
    for (const agent of agents) {
      const target = `${REX_PROVIDER}/${agent.name}`;
      byTarget.set(target, { ...agent, target });
    }
    return new RexCatalog(byTarget, errors);
  }

  /**
   * FR9: read every `<home>/rex/agents/*.json`. A missing directory is an empty catalog (nothing is
   * installed yet); a malformed file is one {@link RexCatalogError}; nothing here throws.
   */
  static load(home: string): RexCatalog {
    const directory = join(home, REX_AGENTS_DIR);
    let entries: string[];
    try {
      entries = readdirSync(directory);
    } catch {
      return RexCatalog.empty();
    }
    const byTarget = new Map<string, RexAgentDefinition>();
    const errors: RexCatalogError[] = [];
    for (const entry of [...entries].sort()) {
      if (!entry.endsWith(".json")) continue;
      const file = join(directory, entry);
      const name = entry.slice(0, -".json".length);
      if (!REX_AGENT_NAME_PATTERN.test(name)) {
        errors.push({ file, name, message: "name: invalid" });
        continue;
      }
      let text: string;
      try {
        if (!statSync(file).isFile()) {
          errors.push({ file, name, message: "file: not a regular file" });
          continue;
        }
        text = readFileSync(file, "utf8");
      } catch {
        errors.push({ file, name, message: "file: unreadable" });
        continue;
      }
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch {
        errors.push({ file, name, message: "json: invalid" });
        continue;
      }
      const parsed = RexAgentFileSchema.safeParse(raw);
      if (!parsed.success) {
        errors.push({ file, name, message: describeIssues(parsed.error) });
        continue;
      }
      const input = parsed.data.input ?? "terminal";
      const definition: RexAgentDefinition = {
        name,
        target: `${REX_PROVIDER}/${name}`,
        argv: [...parsed.data.argv],
        input,
        ...(parsed.data.cwd === undefined ? {} : { cwd: parsed.data.cwd }),
        ...(parsed.data.promptArg === undefined ? {} : { promptArg: parsed.data.promptArg }),
      };
      byTarget.set(definition.target, definition);
    }
    return new RexCatalog(byTarget, errors);
  }

  /** Is this `rex/<name>` target (or an alias provider spelling) installed? */
  has(target: string): boolean {
    const canonical = rexTargetOf(target);
    return canonical !== undefined && this.#targets.has(canonical);
  }

  /** The definition behind a target, or `undefined` when it is not installed (FR9). */
  agentFor(target: string): RexAgentDefinition | undefined {
    const canonical = rexTargetOf(target);
    return canonical === undefined ? undefined : this.#byTarget.get(canonical);
  }

  /** The definition with exactly this canonical name (a CLI's `rm`/`show`), or `undefined`. */
  agent(name: string): RexAgentDefinition | undefined {
    return this.#byTarget.get(`${REX_PROVIDER}/${name}`);
  }

  /** Every canonical `rex/<name>`, sorted. */
  get targets(): readonly string[] {
    return this.#canonical;
  }

  /** Every installed definition, sorted by target. */
  get agents(): readonly RexAgentDefinition[] {
    return this.#agents;
  }

  /** Every file that could not be read, sorted by file name. */
  get errors(): readonly RexCatalogError[] {
    return this.#errors;
  }

  /**
   * FR12: the roster `GET /info` publishes as `ExecutorInfo.templates` — one canonical
   * `rex/<name>` per installed agent, sorted. `argos serve` caps it (`EXECUTOR_TEMPLATE_LIMIT`).
   */
  describe(): readonly string[] {
    return this.#canonical;
  }

  /**
   * Every rex target of the playbook (main graph and after-tasks) that is not installed. Steps
   * whose resolved agent is another substrate are ignored, so the host's existing
   * `model_unavailable` refusal keeps its meaning: a Paseo target on a rex run fails inside its
   * first step, not here.
   */
  missingTargets(
    ir: PlaybookIR,
    inputs?: Readonly<Record<string, Scalar>>,
  ): readonly string[] {
    const missing = new Set<string>();
    const steps: StepIR[] = [...ir.steps, ...ir.after.flatMap((after) => after.steps)];
    for (const step of steps) {
      for (const target of resolveStepTargets(step)) {
        const canonical = rexTargetOf(renderTarget(target, inputs));
        if (canonical !== undefined && !this.#targets.has(canonical)) missing.add(canonical);
      }
    }
    return [...missing].sort();
  }
}
