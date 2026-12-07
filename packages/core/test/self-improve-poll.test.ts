import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { loadPlaybook } from "../src/playbook/load.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const script = join(root, ".argos/scripts/self-improve-poll.mjs");
const repo = "thaodangspace/argos";
const author = "dtonair";

function issue(number: number, overrides: Record<string, unknown> = {}) {
  return {
    number,
    state: "open",
    created_at: "2026-12-01T00:00:00Z",
    user: { login: author, type: "User" },
    title: "Do not print the issue title",
    body: "Do not print the issue body",
    ...overrides,
  };
}

function poll(pages: unknown, options: { apiFails?: boolean; repository?: string; pulls?: unknown } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "argos-self-improve-"));
  try {
    // Shadow gh completely. The stub only recognizes the two explicit GET calls.
    writeFileSync(join(dir, "gh"), `#!/usr/bin/env node
const { appendFileSync, readFileSync } = require("node:fs");
const fixture = JSON.parse(readFileSync("fixture.json", "utf8"));
const args = process.argv.slice(2);
appendFileSync("calls.jsonl", JSON.stringify(args) + "\\n");
if (process.env.GH_PROMPT_DISABLED !== "1") process.exit(2);
const request = args.join(" ");
if (request === "api --hostname github.com --method GET repos/${repo}") {
  console.log(JSON.stringify(fixture.repository));
} else if (request === "api --hostname github.com --method GET --paginate --slurp repos/${repo}/issues?state=open&per_page=100") {
  if (fixture.apiFails) {
    console.error("private debug response from gh");
    process.exit(1);
  }
  console.log(JSON.stringify(fixture.pages));
} else if (request === "api --hostname github.com --method GET --paginate --slurp repos/${repo}/pulls?state=open&per_page=100") {
  console.log(JSON.stringify(fixture.pulls));
} else process.exit(3);
`, { mode: 0o755 });
    writeFileSync(join(dir, "fixture.json"), JSON.stringify({
      repository: { full_name: options.repository ?? repo },
      pages,
      pulls: options.pulls ?? [[]],
      apiFails: options.apiFails === true,
    }));
    const result = spawnSync(script, [], {
      cwd: dir,
      env: { PATH: [dir, dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter), HOME: dir },
      encoding: "utf8",
      timeout: 5000,
    });
    if (result.error) throw result.error;
    const calls = readFileSync(join(dir, "calls.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    return { ...result, calls };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const issueOutput = (number: number) => ({
  dryRun: true,
  candidate: { number, url: `https://github.com/${repo}/issues/${number}` },
});

describe("self-improve poll dry-run", () => {
  it("loads a Paseo-pinned playbook with only a script and no isolation", async () => {
    const ir = await loadPlaybook(root, "self-improve-poll");
    expect(ir).toMatchObject({
      executor: "paseo",
      isolation: { mode: "none" },
      steps: [{
        id: "select_issue",
        kind: "script",
        script: { run: "self-improve-poll.mjs", env: [] },
        outputs: { stdout: { type: "string" } },
      }],
    });
    expect(ir.steps).toHaveLength(1);
  });

  it("returns no candidate when the queue is empty or all items are ineligible", () => {
    const result = poll([[], [
      issue(1, { pull_request: {} }),
      issue(2, { user: { login: "someone-else", type: "User" }, author_association: "OWNER" }),
      issue(3, { user: { login: "dtonair[bot]", type: "Bot" }, labels: [{ name: "argos:ready" }] }),
      issue(4, { state: "closed" }),
    ]]);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ dryRun: true, candidate: null });
    expect(result.calls).toHaveLength(2);
  });

  it("reports one candidate without a label and does not print its title or body", () => {
    const result = poll([[issue(23, { labels: [] })]]);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(issueOutput(23));
    expect(result.stderr).toBe("");
  });

  it("picks the oldest across pages and breaks ties by issue number", () => {
    const result = poll([[
      issue(1, { created_at: "2026-12-04T00:00:00Z" }),
      issue(9),
    ], [issue(7, { user: { login: "thaodangspace", type: "User" } }), issue(11)]]);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(issueOutput(7));
  });

  it("waits for an existing draft pilot PR from this repo instead of selecting another issue", () => {
    const draft = { state: "open", draft: true, head: { ref: "argos-issue-22", repo: { full_name: repo } } };
    const result = poll([[issue(23)]], { pulls: [[draft]] });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ dryRun: true, candidate: null });
    expect(result.calls).toHaveLength(3);
  });

  it("fails closed when the repository or the GitHub result cannot be verified", () => {
    const wrongRepo = poll([[issue(23)]], { repository: "another/argos" });
    expect(wrongRepo.status).toBe(1);
    expect(wrongRepo.stderr).toContain("could not verify");
    expect(wrongRepo.stdout).toBe("");
    expect(wrongRepo.calls).toHaveLength(1);

    const response = poll({ unexpected: true });
    expect(response.status).toBe(1);
    expect(response.stdout).toBe("");
    expect(response.stderr).toContain("invalid GitHub issue pages");

    const failure = poll([], { apiFails: true });
    expect(failure.status).toBe(1);
    expect(failure.stdout).toBe("");
    expect(failure.stderr).toContain("could not read open issues");
    expect(failure.stderr).not.toContain("private debug response");
  });
});
