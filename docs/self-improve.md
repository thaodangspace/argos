# Argos self-improvement: poll and manual PR pilot

`self-improve-poll` reads open issues in `thaodangspace/argos` created by the GitHub accounts
`dtonair` or `thaodangspace`. It excludes PRs and does not require a label. It reports the oldest
match (lowest issue number breaks a tie), or `candidate: null`. While a draft or open pilot PR on
this repo's `argos-issue-<number>` branch is waiting for a person, the poll reports no candidate.
It does not include the issue text in the log. An API/auth error fails the step rather than reporting
an empty queue.

The poll has **no issue claims, worker dispatch, or GitHub writes**. Repeated polls may report the
same issue. No schedule is installed or enabled by this change.

## Try it manually

Use a logged-in `gh` for `github.com` and put `gh` and `node` on `argos serve`'s `PATH`. The playbook
does not grant any extra environment variables to its script; it uses the GitHub CLI login available
to the daemon's user and home.

```sh
argos validate "$PWD"
argos run self-improve-poll --cwd "$PWD"
argos status <runId> --json
```

Look for the JSON result in the `select_issue` step's stdout. To register the hourly schedule
**without enabling it**, optionally run:

```sh
argos schedule add self-improve-poll --id self-improve-poll \
  --cwd "$PWD" --cron '0 * * * *' --tz UTC --overlap skip --paused
```

## Run one issue through the PR pilot

`self-improve-issue` runs the entire flow in one run: it selects an issue, ends with `no_issue` if
there is none, and otherwise creates one Argos worktree from `origin/main` before opening the
brief gate. Start it manually only when no previous pilot is active. Use a server and clients built
from a revision that carries the native `kind: worktree` step (this one). The source checkout used
by `--cwd` must be clean when the worktree step runs and must carry this playbook, its script, and
its role, so an ordinary checkout of `main` is enough; a development checkout with uncommitted work
is refused with `worktree_base_dirty`. Keep that checkout until the worktree is removed.

```sh
argos run self-improve-issue --cwd /absolute/path/to/clean/argos --json
argos status <runId> --json
```

1. At `brief`, read the selected issue from `select_issue` stdout and use the `worktree.path` from
   `argos status`. In that worktree, find its admin directory
   with `git rev-parse --absolute-git-dir`. Create `self-improve/issue.md` under that directory with
   the issue URL, an operator-checked brief, permissible files and test expectations. Keep it out
   of the checkout and PR. Decide `brief:1` as `ready` (or `stop` if the issue is unsafe or unclear).
2. Planner and reviewer use Pi `openai-codex/gpt-6.2-sol` (`medium`); implementer uses Pi
   `opencode-go/deepseek-v4.1-flash` (`high`). They share the worktree. To watch live sessions use
   `paseo ls --global --label 'argos/run=<runId>'`. The plan and latest findings are handoff files
   in the same admin subdirectory as the brief.
3. At each `publish_pr` gate, verify the diff from `worktree.baseSha`, the commit, and the clean
   checkout. Publish from a trusted operator context: open a draft PR against `main` with head
   `argos-issue-<number>` on the initial pass, then update the **same** branch and PR without
   force-pushing. Confirm the PR's remote HEAD
   matches the local candidate. Choose `published` with a comment containing `base=<base SHA>`,
   `head=<published SHA>`, and the PR URL. If anything does not match, do not approve the gate.
4. `changes_requested` returns to `implement` at most three times before opening a loop-limit gate.
   `needs_human` stops for inspection. `approved` ends the run; compare its `reviewed_sha` to the
   current PR HEAD and check GitHub's required checks before merging **manually**. Only after the
   merge and a terminal run should the operator run `argos worktree rm <runId>`.

The playbook never runs a credentialed GitHub command. This is an operator-controlled pilot, **not
an agent sandbox**: Argos's `readonly` role detects checkout changes, and a same-user Paseo agent
can still access that user's files. Use only a trusted, scoped issue; an unattended publisher needs
separate credentials and an execution boundary. Durable issue claims and auto-merge are not part
of the pilot. Only one hourly schedule should be active. To migrate from `self-improve-poll`, pause it
and register `self-improve-issue` with the desired clean `--cwd`, `--cron '0 * * * *'`, and
`--overlap skip` after upgrading the daemon. The hourly run will still wait at the human gates.
