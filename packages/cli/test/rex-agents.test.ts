/**
 * `argos rex agents add|ls|rm` (spec FR9–FR12; plan Phase 4).
 *
 * `src/commands/rex-agents.ts` restates the core catalog's definition schema on purpose: `src/` may
 * not import `@thaodangspace/argos-core/rex` (`test/import-graph.test.ts`), and the command is an
 * offline file writer, not an adapter. This suite is what keeps the copy honest — every write is
 * read back with `RexCatalog.load`, a file the catalog refuses is refused by `ls` with the same
 * reason, and the shape `argos doctor` prints is executed end to end.
 *
 * Every test runs the real CLI against a temp `ARGOS_HOME` and asserts the filesystem, because the
 * two things that can silently go wrong here are "wrote when it should not have" and "left a
 * directory behind".
 */

import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import {
  RexCatalog,
  createFakeRexPort,
  createRexStepExecutor,
} from "@thaodangspace/argos-core/rex";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { rexCheck } from "../src/commands/doctor.js";
import { runCli } from "../src/main.js";
import { capture, withEnv } from "./support/cli.js";
import { HC_EXECUTOR, PASEO_EXECUTOR, REX_EXECUTOR } from "./support/fixtures.js";

interface Workspace {
  /** The whole temp tree; a dry run or a refusal must leave it byte identical. */
  readonly root: string;
  /** `$ARGOS_HOME`, not created up front: `add` is allowed to create `rex/agents` only. */
  readonly argos: string;
  restore(): void;
}

let workspace: Workspace;

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "argos-rex-agents-"));
  const argos = join(root, "argos");
  workspace = { root, argos, restore: withEnv({ ARGOS_HOME: argos }) };
});

afterEach(() => {
  workspace.restore();
  rmSync(workspace.root, { recursive: true, force: true });
});

function agentsDir(home: string = workspace.argos): string {
  return join(home, "rex", "agents");
}

function definitionFile(name: string, home: string = workspace.argos): string {
  return join(agentsDir(home), `${name}.json`);
}

/** Every path under `dir`, with its mode and content (or symlink target) — the `hc` precedent. */
function snapshot(dir: string): string[] {
  const found: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current).sort()) {
      const path = join(current, entry);
      const stat = lstatSync(path);
      const rel = relative(dir, path);
      if (stat.isDirectory()) {
        found.push(`dir ${rel} ${(stat.mode & 0o777).toString(8)}`);
        walk(path);
      } else {
        found.push(`file ${rel} ${(stat.mode & 0o777).toString(8)} ${readFileSync(path, "utf8")}`);
      }
    }
  };
  if (existsSync(dir)) walk(dir);
  return found;
}

async function invoke(argv: readonly string[]): Promise<{
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  json<T>(): T;
}> {
  const captured = capture();
  const code = await runCli(argv, captured.io);
  const stdout = captured.stdout();
  return {
    code,
    stdout,
    stderr: captured.stderr(),
    json<T>(): T {
      return JSON.parse(stdout) as T;
    },
  };
}

interface AgentJson {
  readonly name: string;
  readonly argv?: readonly string[];
  readonly cwd?: string;
  readonly input?: "terminal" | "file";
  readonly promptArg?: string;
  readonly executable: boolean;
  readonly source: "home";
  readonly file?: string;
  readonly error?: string;
}

interface ListJson {
  readonly home: string;
  readonly agents: readonly AgentJson[];
}

/** A real executable for `argv[0]`: the Node running the suite is always one. */
const nodeBin = process.execPath;

/** An executable regular file of our own, so a test can delete what a definition names. */
function makeScript(name: string): string {
  const file = join(workspace.root, name);
  writeFileSync(file, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return file;
}

/**
 * The command `argos doctor` tells an operator to run when no agent is installed, read out of
 * `rexCheck` itself: the empty-roster hint and `argos rex agents ls` must print one string, and the
 * parity test executes it verbatim.
 */
function doctorHintTemplate(): string {
  const hint = rexCheck({
    executors: [PASEO_EXECUTOR, HC_EXECUTOR, { ...REX_EXECUTOR, templates: [] }],
  }).detail;
  const shape = /run `(argos rex agents add <name> --argv '\[…\]')`/.exec(hint ?? "");
  if (shape === null) throw new Error(`unexpected doctor hint: ${hint}`);
  return shape[1] as string;
}

describe("argos rex agents add", () => {
  it("writes one definition, lists it, and removes it", async () => {
    const added = await invoke(["rex", "agents", "add", "claude", "--argv", JSON.stringify([nodeBin, "--version"])]);
    expect(added.stderr).toBe("");
    expect(added.code).toBe(0);
    expect(added.stdout).toContain("claude -> rex/claude");
    expect(added.stdout).toContain(definitionFile("claude"));
    expect(added.stdout).toContain("restart `argos serve`");

    // Only `rex/agents/<name>.json` was created, at the modes the spec names.
    expect(snapshot(workspace.root)).toEqual([
      "dir argos 700",
      "dir argos/rex 700",
      "dir argos/rex/agents 700",
      `file argos/rex/agents/claude.json 600 ${readFileSync(definitionFile("claude"), "utf8")}`,
    ]);
    expect(JSON.parse(readFileSync(definitionFile("claude"), "utf8"))).toEqual({
      argv: [nodeBin, "--version"],
      input: "terminal",
    });
    // FR27-adjacent hygiene: nothing else in `$ARGOS_HOME` appeared.
    expect(readdirSync(workspace.argos).sort()).toEqual(["rex"]);

    const listed = await invoke(["rex", "agents", "ls", "--json"]);
    expect(listed.code).toBe(0);
    expect(listed.json<ListJson>()).toEqual({
      home: workspace.argos,
      agents: [
        {
          name: "claude",
          argv: [nodeBin, "--version"],
          input: "terminal",
          executable: true,
          source: "home",
        },
      ],
    });
    expect((await invoke(["rex", "agents", "ls"])).stdout).toContain(
      `claude  terminal  ok  ${nodeBin} --version`,
    );

    const removed = await invoke(["rex", "agents", "rm", "claude", "--json"]);
    expect(removed.stderr).toBe("");
    expect(removed.code).toBe(0);
    expect(removed.json<unknown>()).toEqual({
      home: workspace.argos,
      name: "claude",
      path: definitionFile("claude"),
      dryRun: false,
      removed: true,
    });
    expect(existsSync(definitionFile("claude"))).toBe(false);
    expect((await invoke(["rex", "agents", "ls", "--json"]))
      .json<ListJson>()).toEqual({ home: workspace.argos, agents: [] });
  });

  it("records the file-input mode and its promptArg", async () => {
    const result = await invoke([
      "rex",
      "agents",
      "add",
      "file-driven",
      "--argv",
      JSON.stringify([nodeBin, "step.mjs", "--prompt-file"]),
      "--cwd",
      workspace.root,
      "--input",
      "file",
      // A value that starts with `--` needs the `=` form: the flag parser would read
      // `--prompt-arg --prompt-file` as two flags (the same rule as every other argos flag).
      "--prompt-arg=--prompt-file",
      "--json",
    ]);
    expect(result.code).toBe(0);
    expect(result.json<{ agent: AgentJson }>().agent).toEqual({
      name: "file-driven",
      argv: [nodeBin, "step.mjs", "--prompt-file"],
      cwd: workspace.root,
      input: "file",
      promptArg: "--prompt-file",
      executable: true,
      source: "home",
    });
    expect(JSON.parse(readFileSync(definitionFile("file-driven"), "utf8"))).toEqual({
      argv: [nodeBin, "step.mjs", "--prompt-file"],
      cwd: workspace.root,
      input: "file",
      promptArg: "--prompt-file",
    });
  });

  it("prints the plan and writes nothing under --dry-run", async () => {
    const before = snapshot(workspace.root);
    const result = await invoke([
      "rex",
      "agents",
      "add",
      "claude",
      "--argv",
      JSON.stringify([nodeBin]),
      "--dry-run",
      "--json",
    ]);
    expect(result.code).toBe(0);
    const body = result.json<{ home: string; path: string; dryRun: boolean; agent: AgentJson }>();
    expect(body).toEqual({
      home: workspace.argos,
      path: definitionFile("claude"),
      dryRun: true,
      agent: { name: "claude", argv: [nodeBin], input: "terminal", executable: true, source: "home" },
    });
    expect(snapshot(workspace.root)).toEqual(before);
    expect(existsSync(agentsDir()), "a dry run must not even create the directory").toBe(false);

    expect((await invoke(["rex", "agents", "add", "claude", "--argv", JSON.stringify([nodeBin]), "--dry-run"]))
      .stdout).toContain("(dry run)");
    expect(snapshot(workspace.root)).toEqual(before);

    // The same for `rm`: the plan names the file and nothing is unlinked.
    expect((await invoke(["rex", "agents", "add", "claude", "--argv", JSON.stringify([nodeBin])])).code).toBe(0);
    const installed = snapshot(workspace.root);
    const plan = await invoke(["rex", "agents", "rm", "claude", "--dry-run", "--json"]);
    expect(plan.code).toBe(0);
    expect(plan.json<unknown>()).toEqual({
      home: workspace.argos,
      name: "claude",
      path: definitionFile("claude"),
      dryRun: true,
      removed: false,
    });
    expect(snapshot(workspace.root)).toEqual(installed);
    expect((await invoke(["rex", "agents", "rm", "claude", "--dry-run"])).stdout).toContain(
      "would remove",
    );
  });

  it("refuses to replace an existing agent without --force, and replaces with it", async () => {
    expect((await invoke(["rex", "agents", "add", "claude", "--argv", JSON.stringify([nodeBin])])).code).toBe(0);
    const before = snapshot(workspace.root);

    const duplicate = await invoke(["rex", "agents", "add", "claude", "--argv", JSON.stringify([nodeBin])]);
    expect(duplicate.code).toBe(2);
    expect(duplicate.stderr).toContain("agent_exists");
    expect(duplicate.stderr).toContain("--force");
    expect(snapshot(workspace.root)).toEqual(before);

    const forced = await invoke([
      "rex",
      "agents",
      "add",
      "claude",
      "--argv",
      JSON.stringify([nodeBin, "-e", "0"]),
      "--force",
    ]);
    expect(forced.stderr).toBe("");
    expect(forced.code).toBe(0);
    expect(JSON.parse(readFileSync(definitionFile("claude"), "utf8"))).toEqual({
      argv: [nodeBin, "-e", "0"],
      input: "terminal",
    });
    expect(lstatSync(definitionFile("claude")).mode & 0o777).toBe(0o600);
  });

  it("refuses an argv[0] that is not an executable regular file", async () => {
    const plain = join(workspace.root, "not-executable.sh");
    writeFileSync(plain, "#!/bin/sh\nexit 0\n", { mode: 0o644 });
    const directory = join(workspace.root, "a-directory");
    mkdirSync(directory);
    const before = snapshot(workspace.root);

    for (const program of [plain, join(workspace.root, "absent"), "definitely-not-a-program-argos"]) {
      const result = await invoke(["rex", "agents", "add", "claude", "--argv", JSON.stringify([program])]);
      expect(result.code, program).toBe(2);
      expect(result.stderr).toContain("agent_invalid");
      expect(result.stderr).toContain(JSON.stringify(program));
    }
    // A directory is not a regular file either.
    expect((await invoke(["rex", "agents", "add", "claude", "--argv", JSON.stringify([directory])])).code).toBe(2);

    expect(snapshot(workspace.root)).toEqual(before);
    expect(existsSync(agentsDir())).toBe(false);
  });

  it("accepts a bare name found on PATH and a ./ relative path", async () => {
    const script = makeScript("house-step.mjs");
    const relativePath = `./${relative(process.cwd(), script)}`;
    expect((await invoke(["rex", "agents", "add", "relative", "--argv", JSON.stringify([relativePath])])).code).toBe(0);
    // `node` is on PATH wherever this suite runs (it is running it).
    const onPath = await invoke(["rex", "agents", "add", "by-name", "--argv", JSON.stringify(["node"])]);
    expect(onPath.stderr).toBe("");
    expect(onPath.code).toBe(0);
  });

  it("refuses a relative --cwd, a missing promptArg, and a stray --prompt-arg", async () => {
    const before = snapshot(workspace.root);
    const relativeCwd = await invoke([
      "rex", "agents", "add", "claude", "--argv", JSON.stringify([nodeBin]), "--cwd", "relative/dir",
    ]);
    expect(relativeCwd.code).toBe(2);
    expect(relativeCwd.stderr).toContain("agent_invalid");
    expect(relativeCwd.stderr).toContain("--cwd");

    const missingPromptArg = await invoke([
      "rex", "agents", "add", "claude", "--argv", JSON.stringify([nodeBin]), "--input", "file",
    ]);
    expect(missingPromptArg.code).toBe(2);
    expect(missingPromptArg.stderr).toContain("--input file requires --prompt-arg");

    // The reverse: a promptArg in terminal mode is never used, so it is refused rather than written.
    const strayPromptArg = await invoke([
      "rex", "agents", "add", "claude", "--argv", JSON.stringify([nodeBin]), "--prompt-arg=--prompt-file",
    ]);
    expect(strayPromptArg.code).toBe(2);
    expect(strayPromptArg.stderr).toContain("--prompt-arg only applies to --input file");

    expect(snapshot(workspace.root)).toEqual(before);
  });

  it("refuses a malformed --argv and an unknown --input, writing nothing", async () => {
    const before = snapshot(workspace.root);
    const bad: Array<[string, string]> = [
      ["not json", "not json"],
      ["an object", JSON.stringify({ argv: [nodeBin] })],
      ["an empty array", "[]"],
      ["a non-string element", JSON.stringify([nodeBin, 42])],
      ["an empty program", JSON.stringify(["", "x"])],
    ];
    for (const [label, value] of bad) {
      const result = await invoke(["rex", "agents", "add", "claude", "--argv", value]);
      expect(result.code, label).toBe(2);
      expect(result.stderr, label).toContain("agent_invalid");
      expect(result.stderr, label).toContain("--argv");
    }
    const input = await invoke([
      "rex", "agents", "add", "claude", "--argv", JSON.stringify([nodeBin]), "--input", "screen",
    ]);
    expect(input.code).toBe(2);
    expect(input.stderr).toContain("--input");
    expect(snapshot(workspace.root)).toEqual(before);
  });

  it("refuses a name outside the catalog's charset and never leaves the agents directory", async () => {
    const before = snapshot(workspace.root);
    for (const name of ["Claude", "claude.json", "../escape", ".hidden"]) {
      const result = await invoke(["rex", "agents", "add", name, "--argv", JSON.stringify([nodeBin])]);
      expect(result.code, name).toBe(2);
      expect(result.stderr, name).toContain("agent_invalid");
    }
    expect(snapshot(workspace.root)).toEqual(before);
    expect(existsSync(join(workspace.root, "escape.json"))).toBe(false);
  });

  it("is a usage error without --argv, without a name, with an unknown flag, or with a bad sub-command", async () => {
    const calls: Array<readonly string[]> = [
      ["rex", "agents", "add", "claude"],
      ["rex", "agents", "add"],
      ["rex", "agents", "add", "claude", "--argv", JSON.stringify([nodeBin]), "--nope", "x"],
      ["rex", "agents"],
      ["rex", "agents", "show", "claude"],
      ["rex", "templates", "ls"],
      ["rex"],
    ];
    for (const argv of calls) {
      const result = await invoke(argv);
      expect(result.code, argv.join(" ")).toBe(1);
      expect(result.stderr, argv.join(" ")).toContain("argos: ");
    }
    expect((await invoke(["rex"])).stderr).toContain("rex agents add|ls|rm");
    expect((await invoke(["rex", "agents", "add", "claude"])).stderr).toContain(
      "rex agents add needs --argv '<json array>'",
    );
    expect(snapshot(workspace.root)).toEqual([]);
  });
});

describe("argos rex agents ls", () => {
  it("reports an empty home without creating it", async () => {
    const empty = await invoke(["rex", "agents", "ls", "--json"]);
    expect(empty.code).toBe(0);
    expect(empty.json<ListJson>()).toEqual({ home: workspace.argos, agents: [] });
    expect(existsSync(workspace.argos)).toBe(false);

    const human = await invoke(["rex", "agents", "ls"]);
    expect(human.stdout).toContain(`argos rex agents: ${agentsDir()}`);
    // The exact shape `argos doctor` prints (rexCheck), so a reader sees one command, not two.
    const template = doctorHintTemplate();
    expect(human.stdout).toContain(`no agents installed; run \`${template}\``);
  });

  it("sorts by name and marks a program that has gone away as not executable", async () => {
    const script = makeScript("doomed.sh");
    expect((await invoke(["rex", "agents", "add", "zulu", "--argv", JSON.stringify([nodeBin])])).code).toBe(0);
    expect((await invoke(["rex", "agents", "add", "alpha", "--argv", JSON.stringify([script])])).code).toBe(0);
    rmSync(script);

    const listed = await invoke(["rex", "agents", "ls", "--json"]);
    expect(listed.code).toBe(0);
    const agents = listed.json<ListJson>().agents;
    expect(agents.map((agent) => agent.name)).toEqual(["alpha", "zulu"]);
    expect(agents[0]?.executable).toBe(false);
    expect(agents[1]?.executable).toBe(true);
    expect((await invoke(["rex", "agents", "ls"])).stdout).toContain("alpha  terminal  missing program");

    // A definition is never removed just because its program is: the operator decides.
    expect(existsSync(definitionFile("alpha"))).toBe(true);
  });

  it("reports a hand-edited definition with the catalog's own reason", async () => {
    mkdirSync(agentsDir(), { recursive: true, mode: 0o700 });
    const broken = {
      "bad-cwd": { argv: [nodeBin], cwd: "relative/dir" },
      "bad-input": { argv: [nodeBin], input: "screen" },
      "bad-prompt": { argv: [nodeBin], input: "file" },
      "bad-argv": { argv: [] },
      "bad-json": undefined,
    };
    for (const [name, value] of Object.entries(broken)) {
      writeFileSync(
        join(agentsDir(), `${name}.json`),
        value === undefined ? "{ not json" : JSON.stringify(value),
        { mode: 0o600 },
      );
    }

    const listed = await invoke(["rex", "agents", "ls", "--json"]);
    expect(listed.code).toBe(0);
    const agents = listed.json<ListJson>().agents;
    expect(agents.map((agent) => agent.name)).toEqual([
      "bad-argv",
      "bad-cwd",
      "bad-input",
      "bad-json",
      "bad-prompt",
    ]);
    for (const agent of agents) {
      expect(agent.executable, agent.name).toBe(false);
      expect(agent.argv, agent.name).toBeUndefined();
      expect(agent.file, agent.name).toBe(join(agentsDir(), `${agent.name}.json`));
      expect(agent.error, agent.name).toBeTruthy();
    }

    // Parity: the core catalog refuses exactly the same files, for exactly the same reasons.
    const catalog = RexCatalog.load(workspace.argos);
    expect(catalog.errors.map((error) => error.name)).toEqual(agents.map((agent) => agent.name));
    expect(agents.map((agent) => agent.error)).toEqual(catalog.errors.map((error) => error.message));

    const human = await invoke(["rex", "agents", "ls"]);
    expect(human.stdout).toContain("bad-cwd  invalid  cwd: ");
  });
});

describe("argos rex agents rm", () => {
  it("refuses an unknown name and removes nothing", async () => {
    expect((await invoke(["rex", "agents", "add", "claude", "--argv", JSON.stringify([nodeBin])])).code).toBe(0);
    const before = snapshot(workspace.root);
    const result = await invoke(["rex", "agents", "rm", "absent"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("agent_unknown");
    expect(snapshot(workspace.root)).toEqual(before);
  });

  it("refuses a name that could escape the agents directory", async () => {
    // A file that *would* be the target of an unguarded `rm ../x`.
    mkdirSync(workspace.argos, { recursive: true, mode: 0o700 });
    writeFileSync(join(workspace.argos, "escape.json"), "{}\n", { mode: 0o600 });
    const before = snapshot(workspace.root);
    const result = await invoke(["rex", "agents", "rm", "../escape"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("agent_invalid");
    expect(snapshot(workspace.root)).toEqual(before);
  });

  it("is a usage error without a name", async () => {
    expect((await invoke(["rex", "agents", "rm"])).code).toBe(1);
    expect((await invoke(["rex", "agents", "rm", "claude"])).code).toBe(2);
  });
});

describe("argos rex agents --home", () => {
  it("writes and reads the directory --home names, leaving ARGOS_HOME alone", async () => {
    const home = join(workspace.root, "elsewhere");
    const added = await invoke([
      "rex", "agents", "add", "claude", "--argv", JSON.stringify([nodeBin]), "--home", home, "--json",
    ]);
    expect(added.code).toBe(0);
    expect(added.json<{ home: string; path: string }>()).toMatchObject({
      home,
      path: join(home, "rex", "agents", "claude.json"),
    });
    expect(existsSync(workspace.argos)).toBe(false);

    expect((await invoke(["rex", "agents", "ls", "--home", home, "--json"]))
      .json<ListJson>().agents.map((agent) => agent.name)).toEqual(["claude"]);
    // Without --home the same command sees the (empty) ARGOS_HOME.
    expect((await invoke(["rex", "agents", "ls", "--json"])).json<ListJson>().agents).toEqual([]);

    expect((await invoke(["rex", "agents", "rm", "claude", "--home", home, "--json"])).code).toBe(0);
    expect(existsSync(join(home, "rex", "agents", "claude.json"))).toBe(false);
    expect(existsSync(workspace.argos)).toBe(false);
  });
});

describe("parity with the core catalog (FR9)", () => {
  it("writes a definition RexCatalog.load accepts, and refuses a file it refuses", async () => {
    const added = await invoke([
      "rex", "agents", "add", "claude", "--argv", JSON.stringify([nodeBin, "step.mjs"]),
    ]);
    expect(added.code).toBe(0);

    const catalog = RexCatalog.load(workspace.argos);
    expect(catalog.errors).toEqual([]);
    expect(catalog.targets).toEqual(["rex/claude"]);
    expect(catalog.agent("claude")).toMatchObject({
      name: "claude",
      target: "rex/claude",
      argv: [nodeBin, "step.mjs"],
      input: "terminal",
    });

    // The same catalog, pointed at a directory the CLI would refuse to write: one bad `cwd`, one
    // bad `input`, one `file` without `promptArg`, one empty `argv`.
    writeFileSync(definitionFile("bad-cwd"), JSON.stringify({ argv: [nodeBin], cwd: "rel" }));
    writeFileSync(definitionFile("bad-input"), JSON.stringify({ argv: [nodeBin], input: "screen" }));
    writeFileSync(definitionFile("bad-prompt"), JSON.stringify({ argv: [nodeBin], input: "file" }));
    writeFileSync(definitionFile("bad-argv"), JSON.stringify({ argv: [] }));
    const strict = RexCatalog.load(workspace.argos);
    expect(strict.targets).toEqual(["rex/claude"]);
    expect(strict.errors.map((error) => error.name)).toEqual([
      "bad-argv",
      "bad-cwd",
      "bad-input",
      "bad-prompt",
    ]);

    // And the same four shapes through the flags: each one is refused, nothing is written over.
    const refusals: Array<readonly string[]> = [
      ["rex", "agents", "add", "new", "--argv", JSON.stringify([nodeBin]), "--cwd", "rel", "--force"],
      ["rex", "agents", "add", "new", "--argv", JSON.stringify([nodeBin]), "--input", "screen", "--force"],
      ["rex", "agents", "add", "new", "--argv", JSON.stringify([nodeBin]), "--input", "file", "--force"],
      ["rex", "agents", "add", "new", "--argv", "[]", "--force"],
    ];
    for (const argv of refusals) {
      const result = await invoke(argv);
      expect(result.code, argv.join(" ")).toBe(2);
      expect(result.stderr, argv.join(" ")).toContain("agent_invalid");
    }
    expect(existsSync(definitionFile("new"))).toBe(false);
  });

  it("launches and settles the agent the CLI wrote, through the production fake port", async () => {
    // The whole chain in one test, with no server and no socket: the CLI writes the file, the
    // catalog `argos serve` loads reads it, and the executor launches that argv on the
    // deterministic port `ARGOS_FAKE_EXECUTOR=rex` selects.
    const added = await invoke([
      "rex", "agents", "add", "claude", "--argv", JSON.stringify([nodeBin, "step.mjs"]),
    ]);
    expect(added.code).toBe(0);

    const catalog = RexCatalog.load(workspace.argos);
    const port = createFakeRexPort();
    const executor = createRexStepExecutor({ port, catalog, home: workspace.argos });

    const context = {
      requestId: "argos:run-1:build:1",
      label: "argos/run=run-1,argos/step=build,argos/attempt=1",
      runId: "run-1",
      stepId: "build",
      attempt: 1,
      cwd: workspace.root,
      target: "rex/claude",
      targets: ["rex/claude"],
      prompt: "Do the work.",
      outcomes: [],
      outputs: [],
      outputDefs: {},
    };

    const launched = await executor.launch(context);
    expect(launched.target).toBe("rex/claude");

    // The insertion options are exactly what the adapter documents: the CLI's argv, `shell: ""`
    // (never `"none"`), the step cwd, and the attempt's request id as the idempotency key.
    const blocks = port.blocks();
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      requestId: "argos:run-1:build:1",
      shell: "",
      command: [nodeBin, "step.mjs"],
      cwd: workspace.root,
    });
    expect(blocks[0]?.label).toMatch(/^argos-run-1-build-1-[0-9a-f]{12}$/);
    // `terminal` mode puts the prompt in the creation; nothing is ever typed afterwards.
    expect(port.writes).toEqual([]);

    const status = await executor.status({ ...context, agentId: launched.agentId });
    expect(status.state).toBe("done");
    expect(status).not.toHaveProperty("errorCode");
    const collect = executor.collect;
    if (collect === undefined) throw new Error("the rex executor must implement collect");
    await expect(collect({ ...context, agentId: launched.agentId, status })).resolves.toEqual({});
    // One close per settled attempt, and the session is left for the operator.
    expect(port.closes).toHaveLength(1);
    expect(port.sessions()).toHaveLength(1);
  });

  it("runs the exact command shape `argos doctor` prints", async () => {
    // Tokenize the hint itself: the prefix as printed (with `<name>` filled in), then the one real
    // argument the placeholder stands for. A future rename of a flag breaks both sides at once.
    const template = doctorHintTemplate();
    expect(template.endsWith(" --argv '[…]'")).toBe(true);
    const prefix = template.slice(0, template.length - " '[…]'".length);
    const argv = [...prefix.split(" ").map((token) => (token === "<name>" ? "claude" : token))];
    argv.push(JSON.stringify([nodeBin, "--version"]));
    expect(argv[0]).toBe("argos");

    const result = await invoke(argv.slice(1));
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(RexCatalog.load(workspace.argos).has("rex/claude")).toBe(true);
  });
});
