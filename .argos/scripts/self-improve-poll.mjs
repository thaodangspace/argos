#!/usr/bin/env node

import { spawnSync } from "node:child_process";

const repo = "thaodangspace/argos";
const authors = new Set(["dtonair", "thaodangspace"]);

function get(endpoint, description, pagination = []) {
  const result = spawnSync("gh", ["api", "--hostname", "github.com", "--method", "GET", ...pagination, endpoint], {
    env: { ...process.env, GH_PROMPT_DISABLED: "1" },
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    timeout: 45_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error?.code === "ENOENT") throw new Error("GitHub CLI (gh) is not on PATH");
  if (result.error || result.status !== 0) {
    // Do not persist GitHub response bodies or gh debug output in the Argos step log.
    throw new Error(`could not read ${description} from GitHub; check gh auth status --hostname github.com and try again`);
  }
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Error(`invalid GitHub JSON for ${description}`);
  }
}

function pickIssue() {
  const repository = get(`repos/${repo}`, "repository metadata");
  const fullName = repository?.full_name;
  if (typeof fullName !== "string" || fullName.toLowerCase() !== repo) {
    throw new Error(`could not verify the GitHub repository ${repo}`);
  }

  const query = new URLSearchParams({ state: "open", per_page: "100" });
  const pages = get(`repos/${repo}/issues?${query}`, "open issues", ["--paginate", "--slurp"]);
  if (!Array.isArray(pages) || !pages.every(Array.isArray)) throw new Error("invalid GitHub issue pages");

  let oldest;
  for (const page of pages) {
    for (const issue of page) {
      if (issue === null || typeof issue !== "object" || Array.isArray(issue)) throw new Error("invalid GitHub issue entry");
      // GitHub's issues endpoint includes PRs. Use the actual author, not a display name or a label.
      const login = issue.user?.login;
      if (issue.state !== "open" || "pull_request" in issue || issue.user?.type !== "User" ||
          typeof login !== "string" || !authors.has(login.toLowerCase())) continue;
      const created = typeof issue.created_at === "string" ? Date.parse(issue.created_at) : NaN;
      if (!Number.isSafeInteger(issue.number) || issue.number <= 0 || !Number.isFinite(created)) {
        throw new Error("invalid GitHub issue number or creation time");
      }
      if (!oldest || created < oldest.created || (created === oldest.created && issue.number < oldest.number)) {
        oldest = { created, number: issue.number };
      }
    }
  }
  if (oldest === undefined) return null;
  // A finished review is not a finished issue while its pilot PR is still waiting for a person.
  const pulls = get(`repos/${repo}/pulls?state=open&per_page=100`, "open pull requests", ["--paginate", "--slurp"]);
  if (!Array.isArray(pulls) || !pulls.every(Array.isArray)) throw new Error("invalid GitHub pull request pages");
  for (const page of pulls) {
    for (const pull of page) {
      const ref = pull?.head?.ref;
      const source = pull?.head?.repo?.full_name;
      if (pull?.state === "open" && typeof source === "string" && source.toLowerCase() === repo &&
          typeof ref === "string" && /^argos-issue-[1-9][0-9]*$/.test(ref)) return null;
    }
  }
  return { number: oldest.number, url: `https://github.com/${repo}/issues/${oldest.number}` };
}

try {
  console.log(JSON.stringify({ dryRun: true, candidate: pickIssue() }));
} catch (error) {
  console.error(`self-improve-poll: ${error instanceof Error ? error.message : "GitHub read failed"}`);
  process.exitCode = 1;
}
