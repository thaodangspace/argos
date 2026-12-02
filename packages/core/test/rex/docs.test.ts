/**
 * The rex documentation's drift guard (plan Phase 6 verification 3), in the spirit of the
 * `docs/hc-templates.md` test that keeps that page's template table honest.
 *
 * `docs/rex.md` is the page an operator reads before installing an agent, and `AGENTS.md` is the
 * repository memory every later change is written against. Both are prose, so both drift silently —
 * a renamed directory, a new environment knob, a moved `api_revision` bound, or a changed prompt-file
 * shape would leave them lying. Every assertion here is value-based (string containment against a
 * constant the code exports, or against a name read out of `src/rex/`), and names the exact string it
 * wants, so a failure reads as "the docs must say X" rather than "the docs changed".
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  REX_PROMPTS_DIR,
  REX_SESSION_LABEL,
  rexBlockLabel,
} from "../../src/rex/agent-step.js";
import { REX_AGENTS_DIR, REX_AGENT_NAME_PATTERN, REX_PROVIDER } from "../../src/rex/catalog.js";
import {
  FAKE_REX_LAUNCHES_FILE,
  FAKE_REX_RESULT_TEXT,
  FAKE_REX_STATE_FILE,
} from "../../src/rex/fake.js";
import {
  REX_API_REVISION_MAX,
  REX_API_REVISION_MIN,
  REX_BLOCK_METHODS,
  REX_CONTROL_PATH,
  REX_PROTOCOL,
  REX_TERMINAL_FLAVOR,
} from "../../src/rex/port.js";

const REPO = fileURLToPath(new URL("../../../..", import.meta.url));
const SRC_REX = fileURLToPath(new URL("../../src/rex", import.meta.url));

const DOCS_REX = readFileSync(join(REPO, "docs", "rex.md"), "utf8");
const AGENTS = readFileSync(join(REPO, "AGENTS.md"), "utf8");

/** Every `.ts` file under `src/rex`, so a new module's environment read is covered too. */
function rexSources(): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(SRC_REX)) {
    const path = join(SRC_REX, entry);
    if (statSync(path).isDirectory()) continue;
    if (entry.endsWith(".ts") && !entry.endsWith(".test.ts")) files.push(path);
  }
  return files;
}

/** The environment names the adapter itself reads (`process.env["…"]` / `env["…"]`). */
function envNamesInCode(): string[] {
  const names = new Set<string>();
  for (const file of rexSources()) {
    for (const match of readFileSync(file, "utf8").matchAll(
      /(?:process\.env|env)\["([A-Z][A-Z0-9_]*)"\]/g,
    )) {
      if (match[1] !== undefined) names.add(match[1]);
    }
  }
  return [...names].sort();
}

describe("docs/rex.md and AGENTS.md against src/rex", () => {
  it("names the agent registry directory and the agent name pattern", () => {
    const directory = REX_AGENTS_DIR.split("\\").join("/");
    for (const [name, text] of [
      ["docs/rex.md", DOCS_REX],
      ["AGENTS.md", AGENTS],
    ] as const) {
      expect(text, `${name} must name the agent directory ${directory}/`).toContain(`${directory}/`);
      expect(text, `${name} must name <name>.json`).toContain("<name>.json");
      expect(text, `${name} must quote the agent name pattern ${REX_AGENT_NAME_PATTERN.source}`).toContain(
        REX_AGENT_NAME_PATTERN.source,
      );
      expect(text, `${name} must name the canonical ${REX_PROVIDER}/<name> target`).toContain(
        `${REX_PROVIDER}/<name>`,
      );
    }
  });

  it("names the prompt directory, the prompt-file shape, and the reused session label", () => {
    const prompts = REX_PROMPTS_DIR.split("\\").join("/");
    const promptShape = "<runId>.<stepId>.<attempt>.txt";
    for (const [name, text] of [
      ["docs/rex.md", DOCS_REX],
      ["AGENTS.md", AGENTS],
    ] as const) {
      expect(text, `${name} must name the prompt directory ${prompts}/`).toContain(`${prompts}/`);
      expect(text, `${name} must name the prompt file shape ${promptShape}`).toContain(promptShape);
      expect(text, `${name} must name the reused session label ${REX_SESSION_LABEL}`).toContain(
        `session labelled \`${REX_SESSION_LABEL}\``,
      );
    }
  });

  it("quotes the api_revision range the adapter is built for", () => {
    const range = `${REX_API_REVISION_MIN}–${REX_API_REVISION_MAX}`;
    for (const [name, text] of [
      ["docs/rex.md", DOCS_REX],
      ["AGENTS.md", AGENTS],
    ] as const) {
      expect(text, `${name} must quote the range api_revision ${range}`).toMatch(
        new RegExp(`api_revision\`?\\s*(?:\\*\\*)?${range}`),
      );
    }
    // The refusal is `executor_unavailable`, never a mid-run surprise: one word, one code.
    expect(AGENTS, "AGENTS.md must say a bad revision is executor_unavailable").toContain(
      "`executor_unavailable`",
    );
  });

  it("names the transport, the control path, the flavor, and every block method", () => {
    expect(DOCS_REX, `docs/rex.md must name the subprotocol ${REX_PROTOCOL}`).toContain(REX_PROTOCOL);
    expect(DOCS_REX, `docs/rex.md must name the control path ${REX_CONTROL_PATH}`).toContain(
      REX_CONTROL_PATH,
    );
    expect(DOCS_REX, `docs/rex.md must name the flavor ${REX_TERMINAL_FLAVOR}`).toContain(
      REX_TERMINAL_FLAVOR,
    );
    for (const method of Object.values(REX_BLOCK_METHODS)) {
      expect(DOCS_REX, `docs/rex.md must name the block method ${method}`).toContain(method);
    }
    // `/api/help` is the capability document the page tells an operator to read.
    expect(DOCS_REX, "docs/rex.md must name /api/help as the capability document").toContain(
      "/api/help",
    );
  });

  it("names the adoption label the adapter actually builds", () => {
    // Built from `rexBlockLabel`, so a changed label shape fails here before it fails an operator.
    const label = rexBlockLabel(
      { requestId: "argos:run-1:step1:1", runId: "run-1", stepId: "step1", attempt: 1 },
      true,
    );
    // The handover label is `argos-<runId>-<stepId>-<attempt>-<digest>`; the docs quote the shape.
    expect(label).toMatch(/^argos-run-1-step1-1-[0-9a-f]{12}$/);
    expect(DOCS_REX, "docs/rex.md must quote the label shape").toContain(
      "argos-<runId>-<stepId>-<attempt>-<digest>",
    );
    expect(AGENTS, "AGENTS.md must quote the label shape").toContain(
      "argos-<runId 12>-<stepId 24>-<attempt>-<digest 12 hex>",
    );
  });

  it("documents every environment name the adapter reads", () => {
    const names = envNamesInCode();
    // The two endpoint variables plus the two test-only knobs the fake reads itself; the
    // `ARGOS_FAKE_REX_DIR` selector is read by `argos serve`, asserted below.
    expect(names).toEqual([
      "ARGOS_FAKE_REX_BLOCK_STEP",
      "ARGOS_FAKE_REX_RELEASE_FILE",
      "ARGOS_REX_SERVER",
      "REX_SERVER",
      "XDG_RUNTIME_DIR",
    ]);
    for (const name of [...names, "ARGOS_FAKE_EXECUTOR", "ARGOS_FAKE_REX_DIR"]) {
      expect(AGENTS, `AGENTS.md must document ${name}`).toContain(name);
    }
    for (const name of ["ARGOS_REX_SERVER", "REX_SERVER", "ARGOS_FAKE_REX_DIR"]) {
      expect(DOCS_REX, `docs/rex.md must document ${name}`).toContain(name);
    }
  });

  it("names the deterministic fake's two files and its result text", () => {
    for (const file of [FAKE_REX_STATE_FILE, FAKE_REX_LAUNCHES_FILE]) {
      expect(AGENTS, `AGENTS.md must name ${file}`).toContain(file);
      expect(DOCS_REX, `docs/rex.md must name ${file}`).toContain(file);
    }
    // The fake's screen text is a bare JSON object so the fenced-JSON fallback settles it; the docs
    // only have to say that, but the constant must not silently become prose.
    expect(FAKE_REX_RESULT_TEXT.startsWith("{")).toBe(true);
    expect(DOCS_REX, "docs/rex.md must say the fake settles with a JSON-screen").toMatch(
      /`done`/,
    );
  });

  it("documents the `argos rex agents` command forms and the flag-value rule", () => {
    // AGENTS.md owns the layout line and the CLI table; docs/rex.md spells each invocation out.
    expect(AGENTS, "AGENTS.md must document `argos rex agents add|ls|rm`").toContain(
      "`argos rex agents add|ls|rm`",
    );
    expect(AGENTS, "AGENTS.md must carry the `argos rex agents add <name>` CLI row").toContain(
      "argos rex agents add <name>",
    );
    for (const form of [
      "argos rex agents add",
      "argos rex agents ls",
      "argos rex agents rm",
    ]) {
      expect(DOCS_REX, `docs/rex.md must document ${form}`).toContain(form);
    }
    // A flag value starting with `--` needs the `=` form; the smoke run in the page uses it.
    expect(DOCS_REX, "docs/rex.md must show `--prompt-arg=--prompt-file`").toContain(
      "--prompt-arg=--prompt-file",
    );
    expect(AGENTS, "AGENTS.md must state the `=` rule").toContain("`=` form");
  });

  it("keeps the two measured decisions documented in both files", () => {
    for (const [name, text] of [
      ["docs/rex.md", DOCS_REX],
      ["AGENTS.md", AGENTS],
    ] as const) {
      expect(text, `${name} must record the empty-shell decision`).toContain('shell: ""');
      expect(text, `${name} must record that "none" is never sent`).toContain('"none"');
      expect(text, `${name} must record the idempotency_key no-op`).toContain("idempotency_key");
      expect(text, `${name} must state there is no env: channel`).toContain("env:");
    }
  });
});
