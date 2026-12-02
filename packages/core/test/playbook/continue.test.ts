/**
 * FR13–FR15: the step-level `continue: { max }` policy — schema, IR, hash, and refusal shape.
 *
 * Three properties make the key safe to add to a format that already has frozen IRs and hashes:
 *
 * - an **absent** key adds no IR key and moves no hash, so every existing playbook (and every
 *   compat fixture) keeps its bytes;
 * - a declared key is normalized to a canonical `{ max }` (default 2, integer 1..10), so the IR —
 *   and therefore the hash — does not depend on whether the author wrote `continue:` or
 *   `continue: { }`;
 * - the key is refused on a step that has no agent session to re-enter (`gate`, `script`,
 *   `delay`), naming the step and the key rather than silently ignoring it.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { isArgosError, type ArgosError } from "../../src/errors.js";
import type { PlaybookIR, StepIR } from "../../src/playbook/ir.js";
import { loadPlaybook } from "../../src/playbook/index.js";

const FIXTURES = fileURLToPath(new URL("../fixtures", import.meta.url));
const COMPAT = join(FIXTURES, "compat");

// ------------------------------------------------------------------ fixtures

const directories: string[] = [];

/** A scratch repository root; every file is written from its repository-relative path. */
function makeRepo(files: Readonly<Record<string, string>>): string {
  const repo = mkdtempSync(join(tmpdir(), "argos-continue-"));
  directories.push(repo);
  for (const [relativePath, body] of Object.entries(files)) {
    const file = join(repo, relativePath);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, body);
  }
  return repo;
}

afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  }
});

/** One agent step; `extra` is appended at the step's indentation. */
const agentPlaybook = (extra = ""): string =>
  `title: Continue\nsteps:\n  - id: work\n    prompt: Do the work.\n${extra}`;

function loadYaml(yaml: string, id = "pinned"): PlaybookIR {
  const repo = makeRepo({ [`.argos/playbooks/${id}.yaml`]: yaml });
  return loadPlaybook(repo, id);
}

function stepOf(ir: PlaybookIR, id = "work"): StepIR {
  const step = ir.steps.find((candidate) => candidate.id === id);
  if (step === undefined) throw new Error(`no step ${id}`);
  return step;
}

/** Load and return the failure, so each case can assert on code, step, and issues. */
function failure(run: () => unknown): ArgosError {
  try {
    run();
  } catch (error) {
    if (isArgosError(error)) return error;
    throw error;
  }
  throw new Error("the load was expected to fail");
}

// ------------------------------------------------------------------ absent key

describe("continue is additive (FR13/FR15)", () => {
  it("adds no IR key and moves no hash when the key is absent", () => {
    const repo = makeRepo({ ".argos/playbooks/plain.yaml": agentPlaybook() });
    const file = join(repo, ".argos/playbooks/plain.yaml");

    const before = loadPlaybook(repo, "plain");
    expect(Object.hasOwn(stepOf(before), "continue")).toBe(false);
    expect(JSON.stringify(before)).not.toContain('"continue"');

    // Declaring the key is a real declaration: the hash moves, and the canonical shape is present.
    writeFileSync(file, agentPlaybook("    continue: {}\n"));
    const declared = loadPlaybook(repo, "plain");
    expect(stepOf(declared).continue).toEqual({ max: 2 });
    expect(declared.hash).not.toBe(before.hash);

    // Removing it restores the exact original bytes and hash (the key contributes nothing when
    // absent, rather than a default that would change hashes).
    writeFileSync(file, agentPlaybook());
    const after = loadPlaybook(repo, "plain");
    expect(Object.hasOwn(stepOf(after), "continue")).toBe(false);
    expect(after.hash).toBe(before.hash);
    expect(JSON.stringify(after)).toBe(JSON.stringify(before));
  });

  it("leaves every compat fixture without the key (their bytes and hashes are unchanged)", () => {
    for (const id of ["pr", "docs"]) {
      const ir = loadPlaybook(COMPAT, id);
      expect(JSON.stringify(ir)).not.toContain('"continue"');
      for (const step of ir.steps) expect(Object.hasOwn(step, "continue")).toBe(false);
      for (const after of ir.after) {
        for (const step of after.steps) expect(Object.hasOwn(step, "continue")).toBe(false);
      }
      // A second load of the same bytes is the same IR and hash (nothing depends on load order).
      expect(loadPlaybook(COMPAT, id)).toEqual(ir);
    }
  });
});

// ------------------------------------------------------------------ canonical shape

describe("continue normalizes to a canonical shape (FR13/FR15)", () => {
  it("defaults `max` to 2 for `{}` and `{ max: 2 }` alike", () => {
    expect(stepOf(loadYaml(agentPlaybook("    continue: {}\n"))).continue).toEqual({ max: 2 });
    // A second, distinct repo: same file id, different bytes, to prove the shape is the value.
    expect(stepOf(loadYaml(agentPlaybook("    continue:\n      max: 2\n"))).continue).toEqual({
      max: 2,
    });
  });

  it("keeps the declared bounds 1..10 as written", () => {
    for (const max of [1, 5, 10]) {
      expect(
        stepOf(loadYaml(agentPlaybook(`    continue:\n      max: ${max}\n`))).continue,
      ).toEqual({ max });
    }
  });
});

// ------------------------------------------------------------------ refusals

describe("continue refusals (FR13/FR14)", () => {
  it.each([
    ["0", "0"],
    ["11", "11"],
    ["1.5", "1.5"],
    ['"2"', '"2"'],
  ])("refuses max: %s as playbook_invalid naming the step", (_label, yamlValue) => {
    const error = failure(() =>
      loadYaml(agentPlaybook(`    continue:\n      max: ${yamlValue}\n`)),
    );
    expect(error.code).toBe("playbook_invalid");
    expect(error.stepId).toBe("work");
    expect(error.message).toContain("step work");
    expect(error.issues?.some((issue) => issue.stepId === "work")).toBe(true);
  });

  it("refuses a non-object block and an unknown sub-key", () => {
    const scalar = failure(() => loadYaml(agentPlaybook("    continue: 5\n")));
    expect(scalar.code).toBe("playbook_invalid");
    expect(scalar.stepId).toBe("work");

    const unknown = failure(() =>
      loadYaml(agentPlaybook("    continue:\n      max: 2\n      retries: 1\n")),
    );
    expect(unknown.code).toBe("playbook_invalid");
    expect(unknown.stepId).toBe("work");
    expect(unknown.issues?.some((issue) => issue.message.includes("retries"))).toBe(true);
  });

  it.each([
    [
      "gate",
      "steps:\n  - id: review\n    gate: Ship it?\n    continue: {}\n",
    ],
    [
      "script",
      "steps:\n  - id: build\n    script: build.sh\n    continue: {}\n",
    ],
    [
      "delay",
      "steps:\n  - id: wait\n    delay: 30m\n    continue: {}\n",
    ],
  ])("refuses the key on a %s step, naming the step and the key", (_kind, body) => {
    const error = failure(() => loadYaml(`title: Continue\n${body}`));
    expect(error.code).toBe("playbook_invalid");
    expect(error.stepId).toBe(_kind === "delay" ? "wait" : _kind === "script" ? "build" : "review");
    expect(error.message).toContain("continue");
    expect(error.message).toContain("step ");
  });
});
