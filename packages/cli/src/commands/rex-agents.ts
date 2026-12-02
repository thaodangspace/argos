/**
 * `argos rex agents add|ls|rm` (spec FR9–FR12; plan Phase 4).
 *
 * Rex is a terminal host with no template roster, so a `rex/<name>` target means one
 * **operator-owned agent definition**:
 *
 * ```
 * $ARGOS_HOME/rex/agents/<name>.json   =   { "argv": [...], "cwd"?, "input", "promptArg"? }
 * ```
 *
 * This command family is the only writer of that directory. It is deliberately offline: `node:fs`
 * and nothing else — no socket, no SQLite, no spawned process, no HTTP to `argos serve`. The
 * running server reads the same files once at startup (`src/rex/catalog.ts`), which is why `add`
 * and `rm` print the restart hint.
 *
 * **The definition schema is duplicated here on purpose.** `packages/cli/src` may not import
 * `@thaodangspace/argos-core/rex` (the adapter opens a socket, and `test/import-graph.test.ts`
 * pins that), so the strict schema and the name pattern are re-stated below instead of imported.
 * `test/rex-agents.test.ts` is the parity test that keeps the copy honest: it writes with this
 * command and reads back with `RexCatalog.load`, and it asserts that a file the catalog refuses is
 * refused here with the same reason.
 */

import { randomBytes } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";

import { argosHome } from "@thaodangspace/argos-core";
import { z } from "zod";

import { flag, hasFlag, rejectUnknownFlags, type ParsedArgs } from "../args.js";
import {
  EXIT_OK,
  EXIT_RUNTIME,
  EXIT_VALIDATION,
  printJson,
  printJsonError,
  type CliIo,
} from "../output.js";

/** FR9: `<home>/rex/agents`, the one directory this command writes (mirrors the core catalog). */
const AGENTS_DIR = join("rex", "agents");

/** FR9: the agent name charset — 1–32 of `[a-z0-9_-]`, no leading `-` or `.` (no path escape). */
const AGENT_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** Definition file mode (a definition names a program, so it is private like `$ARGOS_HOME`). */
const FILE_MODE = 0o600;

/** Directory mode for `rex/` and `rex/agents/`. */
const DIR_MODE = 0o700;

/** FR11: how the step prompt reaches the program. `terminal` is the default. */
type PromptInput = "terminal" | "file";

/**
 * FR9's file shape, strict — the same object `src/rex/catalog.ts` validates, restated (see the
 * header). The refinements stay separate so a refusal names the field it is about, and the issue
 * codes match the catalog's, so `ls` reports a hand-edited file with the same reason the running
 * server would.
 */
const AgentFileSchema = z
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
    (value) => value.cwd === undefined || (isAbsolute(value.cwd) && !value.cwd.includes("\u0000")),
    { path: ["cwd"], message: "cwd must be an absolute path" },
  )
  .refine((value) => (value.input ?? "terminal") !== "file" || value.promptArg !== undefined, {
    path: ["promptArg"],
    message: "promptArg is required when input is file",
  });

type AgentFile = z.infer<typeof AgentFileSchema>;

/**
 * One entry of `ls --json`. A definition that cannot be read carries `file` + `error` and no
 * `argv`/`input` instead of inventing values, so a consumer can tell "installed" from "broken"
 * without parsing a message.
 */
interface AgentView {
  readonly name: string;
  readonly argv?: readonly string[];
  readonly cwd?: string;
  readonly input?: PromptInput;
  readonly promptArg?: string;
  readonly executable: boolean;
  readonly source: "home";
  readonly file?: string;
  readonly error?: string;
}

/** One refusal: the stable code and a message that names a flag, a name, or a path. */
interface Refusal {
  readonly code: "agent_exists" | "agent_invalid" | "agent_unknown";
  readonly message: string;
}

// ------------------------------------------------------------------ io helpers

function usage(io: CliIo, message: string): number {
  io.stderr(`argos: ${message}\n`);
  return EXIT_RUNTIME;
}

/** A refusal: exit 2, every reason printed (the `hc templates` convention). */
function refuse(io: CliIo, json: boolean, refusals: readonly Refusal[]): number {
  if (json) {
    printJsonError(
      io,
      refusals[0]?.code ?? "agent_invalid",
      refusals.map((refusal) => refusal.message).join("; "),
    );
  } else {
    for (const refusal of refusals) io.stderr(`argos: ${refusal.code}: ${refusal.message}\n`);
  }
  return EXIT_VALIDATION;
}

/** The `$ARGOS_HOME` rule every offline command uses: `--home`, else `ARGOS_HOME`, else `~/.argos`. */
function resolveHome(args: ParsedArgs): string {
  return resolve(flag(args, "home") ?? argosHome());
}

function agentsDir(home: string): string {
  return join(home, AGENTS_DIR);
}

/**
 * The definition path of one name, refusing to leave `<home>/rex/agents`. The name pattern already
 * forbids a separator, so this is a second lock on the same door: a bug must not become a write
 * outside Argos' directory.
 */
function definitionPath(home: string, name: string): string | undefined {
  const dir = agentsDir(home);
  const path = resolve(dir, `${name}.json`);
  return dirname(path) === resolve(dir) ? path : undefined;
}

/** A refusal message for one zod issue: the failing field path and the issue code (value-free). */
function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.map((part) => String(part)).join(".");
      return path.length === 0 ? issue.code : `${path}: ${issue.code}`;
    })
    .join("; ");
}

// ------------------------------------------------------------------ resolvability

/** Is this path a regular file the current user can execute? */
function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * FR10: does `argv[0]` resolve to an executable regular file **today**? An absolute or `./`
 * (or any path-containing) value is checked as a path; a bare name is looked up on `PATH`, exactly
 * as the program itself would be at launch.
 */
function resolvesProgram(program: string): boolean {
  if (program.includes("/") || program.includes(sep)) {
    return isExecutableFile(isAbsolute(program) ? program : resolve(process.cwd(), program));
  }
  const path = process.env["PATH"] ?? "";
  return path
    .split(delimiter)
    .filter((entry) => entry !== "")
    .some((entry) => isExecutableFile(join(entry, program)));
}

/** One definition as `ls --json` and `add --json` publish it. */
function viewOf(name: string, definition: AgentFile): AgentView {
  const input = definition.input ?? "terminal";
  return {
    name,
    argv: [...definition.argv],
    ...(definition.cwd === undefined ? {} : { cwd: definition.cwd }),
    input,
    ...(definition.promptArg === undefined ? {} : { promptArg: definition.promptArg }),
    executable: resolvesProgram(definition.argv[0] as string),
    source: "home",
  };
}

/** A definition file that exists but cannot be used: reported, never fatal (FR9). */
function brokenView(name: string, file: string, error: string): AgentView {
  return { name, executable: false, source: "home", file, error };
}

// ------------------------------------------------------------------ fs reads/writes

/** One entry of the directory, parsed against the catalog's rules. Never throws. */
function readAgent(dir: string, entry: string): AgentView {
  const file = join(dir, entry);
  const name = entry.slice(0, -".json".length);
  if (!AGENT_NAME_PATTERN.test(name)) return brokenView(name, file, "name: invalid");
  let text: string;
  try {
    if (!lstatSync(file).isFile()) return brokenView(name, file, "file: not a regular file");
    text = readFileSync(file, "utf8");
  } catch {
    return brokenView(name, file, "file: unreadable");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return brokenView(name, file, "json: invalid");
  }
  const parsed = AgentFileSchema.safeParse(raw);
  if (!parsed.success) return brokenView(name, file, describeIssues(parsed.error));
  return viewOf(name, parsed.data);
}

/** Every `<home>/rex/agents/*.json`, sorted by name; a missing directory is simply empty. */
function readAgents(home: string): AgentView[] {
  const dir = agentsDir(home);
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.endsWith(".json"))
    .sort()
    .map((entry) => readAgent(dir, entry));
}

/**
 * Write one definition atomically: a sibling temp file (mode `0600`), then `rename`, so a reader
 * sees the old definition or the new one. `rex/agents/` is created `0700`, and only when a write
 * actually happens (a `--dry-run` creates nothing).
 */
function writeDefinition(file: string, text: string): void {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  chmodSync(dir, DIR_MODE);
  const temp = `${file}.argos-tmp-${randomBytes(8).toString("hex")}`;
  try {
    writeFileSync(temp, text, { mode: FILE_MODE });
    chmodSync(temp, FILE_MODE);
    renameSync(temp, file);
  } catch (error) {
    // Never leave a temp file behind for a failure the operator will retry.
    try {
      unlinkSync(temp);
    } catch {
      // Already gone, or never created: nothing to clean.
    }
    throw error;
  }
}

/** The on-disk document: a stable key order and one trailing newline, so a diff is readable. */
function documentText(definition: AgentFile): string {
  const input = definition.input ?? "terminal";
  const document: Record<string, unknown> = { argv: [...definition.argv] };
  if (definition.cwd !== undefined) document["cwd"] = definition.cwd;
  document["input"] = input;
  if (definition.promptArg !== undefined) document["promptArg"] = definition.promptArg;
  return `${JSON.stringify(document, null, 2)}\n`;
}

function humanArgv(agent: AgentView): string {
  return (agent.argv ?? []).join(" ");
}

// ------------------------------------------------------------------ add

/** The `--argv` value: one JSON array of non-empty strings (the shape the doctor hint prints). */
function parseArgv(raw: string | undefined, refusals: Refusal[]): string[] | undefined {
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    refusals.push({
      code: "agent_invalid",
      // The value is not echoed: it is a whole argv line, and a refusal message may end up in a log.
      message: "--argv: not a JSON array of strings",
    });
    return undefined;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    refusals.push({
      code: "agent_invalid",
      message: "--argv: needs a non-empty JSON array, e.g. '[\"node\",\"/path/step.mjs\"]'",
    });
    return undefined;
  }
  if (!parsed.every((item) => typeof item === "string" && item.trim().length > 0)) {
    refusals.push({
      code: "agent_invalid",
      message: "--argv: every element must be a non-empty string",
    });
    return undefined;
  }
  return parsed as string[];
}

/** The definition the flags describe, or `undefined` when a refusal was recorded instead. */
function definitionFrom(
  args: ParsedArgs,
  refusals: Refusal[],
): { readonly name: string; readonly definition: AgentFile } | undefined {
  const name = args.positionals[2] as string;
  if (!AGENT_NAME_PATTERN.test(name)) {
    refusals.push({
      code: "agent_invalid",
      message: `name ${JSON.stringify(name)}: must be 1–32 of [a-z0-9_-] and start with a letter or digit`,
    });
    return undefined;
  }

  const argv = parseArgv(flag(args, "argv"), refusals);
  if (argv === undefined) return undefined;
  const program = argv[0] as string;
  if (!resolvesProgram(program)) {
    refusals.push({
      code: "agent_invalid",
      message: `--argv: argv[0] ${JSON.stringify(program)} is not an executable regular file (an absolute or ./ path, or a name on PATH)`,
    });
  }

  const cwd = flag(args, "cwd");
  if (cwd !== undefined && (!isAbsolute(cwd) || cwd.includes("\u0000"))) {
    refusals.push({ code: "agent_invalid", message: `--cwd: ${JSON.stringify(cwd)} is not absolute` });
  }

  const rawInput = flag(args, "input");
  const input: PromptInput = rawInput === undefined ? "terminal" : (rawInput as PromptInput);
  if (input !== "terminal" && input !== "file") {
    refusals.push({
      code: "agent_invalid",
      message: `--input: ${JSON.stringify(rawInput)} is not terminal or file`,
    });
  }

  const promptArg = flag(args, "prompt-arg");
  if (input === "file" && promptArg === undefined) {
    // FR11: file mode appends promptArg to the argv, so a definition without it could never be
    // delivered; refusing here is the only place the operator can be told.
    refusals.push({ code: "agent_invalid", message: "--input file requires --prompt-arg <arg>" });
  }
  if (input !== "file" && promptArg !== undefined) {
    // The reverse: a promptArg in terminal mode is written but never used, so a typo'd `--input`
    // would look installed and deliver nothing.
    refusals.push({ code: "agent_invalid", message: "--prompt-arg only applies to --input file" });
  }

  if (refusals.length > 0) return undefined;
  const definition: AgentFile = {
    argv,
    ...(cwd === undefined ? {} : { cwd }),
    input,
    ...(promptArg === undefined ? {} : { promptArg }),
  };
  return { name, definition };
}

async function addCommand(args: ParsedArgs, io: CliIo): Promise<number> {
  const unknown = rejectUnknownFlags(args, [
    "argv",
    "cwd",
    "input",
    "prompt-arg",
    "force",
    "dry-run",
    "home",
  ]);
  if (unknown !== undefined) return usage(io, unknown);
  const name = args.positionals[2];
  if (name === undefined || args.positionals.length > 3) {
    return usage(io, "rex agents add needs one agent name");
  }
  if (flag(args, "argv") === undefined) {
    return usage(io, "rex agents add needs --argv '<json array>'");
  }

  const home = resolveHome(args);
  const force = hasFlag(args, "force");
  const dryRun = hasFlag(args, "dry-run");
  const refusals: Refusal[] = [];
  const built = definitionFrom(args, refusals);
  if (built === undefined) return refuse(io, args.json, refusals);

  const file = definitionPath(home, built.name);
  if (file === undefined) {
    return refuse(io, args.json, [
      { code: "agent_invalid", message: `name ${JSON.stringify(built.name)}: outside ${agentsDir(home)}` },
    ]);
  }

  const existing = lstatSync(file, { throwIfNoEntry: false });
  if (existing !== undefined && !existing.isFile()) {
    return refuse(io, args.json, [
      { code: "agent_invalid", message: `${file}: exists and is not a regular file` },
    ]);
  }
  if (existing !== undefined && !force) {
    return refuse(io, args.json, [
      { code: "agent_exists", message: `${file}: already exists (use --force to replace it)` },
    ]);
  }

  const agent = viewOf(built.name, built.definition);
  if (!dryRun) {
    try {
      writeDefinition(file, documentText(built.definition));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (args.json) printJsonError(io, "internal_error", message);
      else io.stderr(`argos: ${message}\n`);
      return EXIT_RUNTIME;
    }
  }

  if (args.json) {
    printJson(io, { home, path: file, dryRun, agent });
    return EXIT_OK;
  }
  io.stdout(`${humanAdd(agent, { home, file, dryRun })}\n`);
  return EXIT_OK;
}

function humanAdd(
  agent: AgentView,
  context: { readonly home: string; readonly file: string; readonly dryRun: boolean },
): string {
  const lines = [
    `argos rex agents add${context.dryRun ? " (dry run)" : ""}: ${agent.name} -> rex/${agent.name}`,
    `  argv       ${humanArgv(agent)}`,
    ...(agent.cwd === undefined ? [] : [`  cwd        ${agent.cwd}`]),
    `  input      ${agent.input ?? "terminal"}${
      agent.promptArg === undefined ? "" : ` (${agent.promptArg})`
    }`,
    `  ${context.dryRun ? "would write" : "wrote      "} ${context.file}`,
  ];
  if (context.dryRun) return lines.join("\n");
  lines.push("  restart `argos serve` if it was already running (it reads the agents at startup)");
  return lines.join("\n");
}

// ------------------------------------------------------------------ ls

async function listCommand(args: ParsedArgs, io: CliIo): Promise<number> {
  const unknown = rejectUnknownFlags(args, ["home"]);
  if (unknown !== undefined) return usage(io, unknown);
  if (args.positionals.length > 2) return usage(io, "rex agents ls takes no arguments");

  const home = resolveHome(args);
  const dir = agentsDir(home);
  const agents = readAgents(home);

  if (args.json) {
    printJson(io, { home, agents });
    return EXIT_OK;
  }
  io.stdout(`${humanList(dir, agents)}\n`);
  return EXIT_OK;
}

function humanList(dir: string, agents: readonly AgentView[]): string {
  const lines = [`argos rex agents: ${dir}`];
  if (agents.length === 0) {
    // The same shape `argos doctor` prints when the roster is empty (`rexCheck`).
    lines.push("  no agents installed; run `argos rex agents add <name> --argv '[…]'`");
    return lines.join("\n");
  }
  for (const agent of agents) {
    if (agent.error !== undefined) {
      lines.push(`  ${agent.name}  invalid  ${agent.error}`);
      continue;
    }
    const state = agent.executable ? "ok" : "missing program";
    lines.push(`  ${agent.name}  ${agent.input ?? "terminal"}  ${state}  ${humanArgv(agent)}`);
  }
  return lines.join("\n");
}

// ------------------------------------------------------------------ rm

async function removeCommand(args: ParsedArgs, io: CliIo): Promise<number> {
  const unknown = rejectUnknownFlags(args, ["dry-run", "home"]);
  if (unknown !== undefined) return usage(io, unknown);
  const name = args.positionals[2];
  if (name === undefined || args.positionals.length > 3) {
    return usage(io, "rex agents rm needs one agent name");
  }
  const home = resolveHome(args);
  const dryRun = hasFlag(args, "dry-run");
  if (!AGENT_NAME_PATTERN.test(name)) {
    return refuse(io, args.json, [
      {
        code: "agent_invalid",
        message: `name ${JSON.stringify(name)}: must be 1–32 of [a-z0-9_-] and start with a letter or digit`,
      },
    ]);
  }
  const file = definitionPath(home, name);
  if (file === undefined) {
    return refuse(io, args.json, [
      { code: "agent_invalid", message: `name ${JSON.stringify(name)}: outside ${agentsDir(home)}` },
    ]);
  }
  const existing = lstatSync(file, { throwIfNoEntry: false });
  if (existing === undefined) {
    return refuse(io, args.json, [
      { code: "agent_unknown", message: `${file}: no such agent (run \`argos rex agents ls\`)` },
    ]);
  }
  if (!existing.isFile()) {
    return refuse(io, args.json, [
      { code: "agent_invalid", message: `${file}: not a regular file` },
    ]);
  }

  if (!dryRun) {
    try {
      unlinkSync(file);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (args.json) printJsonError(io, "internal_error", message);
      else io.stderr(`argos: ${message}\n`);
      return EXIT_RUNTIME;
    }
  }

  if (args.json) {
    printJson(io, { home, name, path: file, dryRun, removed: !dryRun });
    return EXIT_OK;
  }
  const lines = [
    `argos rex agents rm${dryRun ? " (dry run)" : ""}: ${name}`,
    `  ${dryRun ? "would remove" : "removed    "} ${file}`,
  ];
  if (!dryRun) {
    lines.push("  restart `argos serve` if it was already running (it reads the agents at startup)");
  }
  io.stdout(`${lines.join("\n")}\n`);
  return EXIT_OK;
}

// ------------------------------------------------------------------ entry

export async function rexCommand(args: ParsedArgs, io: CliIo): Promise<number> {
  const group = args.positionals[0];
  if (group !== "agents") {
    return usage(io, "rex needs a sub-command: rex agents add|ls|rm");
  }
  const sub = args.positionals[1];
  if (sub === "add") return addCommand(args, io);
  if (sub === "ls") return listCommand(args, io);
  if (sub === "rm") return removeCommand(args, io);
  return usage(io, "rex agents needs a sub-command: add|ls|rm");
}
