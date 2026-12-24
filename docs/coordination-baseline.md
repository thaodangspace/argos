# Coordination baseline — Phase 0 (ADR 02 P0 / spec 03)

Date: 2026-12-16 · Argos `3028644` · pilot: inspect → verify, goal `checks_verified`.
Scope: measurement and writer inventory only. No production code, schedules, cron, PRs, SQLite, restarts or live
writes were changed. All evidence was read via the read-only Argos CLI on the live host and read-only Bitbucket GET
requests; no raw PR metadata, credentials, prompts, transcripts, logs, diffs or personal identifiers are copied here.
The synthetic fixture is `packages/core/test/fixtures/coordination/pilot.json`.

## 1. Measurement of `va-merge-loop-engine`

### 1.1 Window and classification

- **Full window attempted:** `(2026-12-09T12:00Z, 2026-12-16T12:00Z]` = **336 due fire instants** of the
  `0,30 * * * *` schedule (`overlap: skip`, `catchUp: 0`, `keep: 96`, timezone Asia/Ho_Chi_Minh; UTC minute unchanged).
  Measurement instant: `2026-12-16T12:05Z`.
- **Fire classification:** `started` = schedule created a run; `skipped_overlap` = scheduled fire refused because
  the schedule's `liveRunId` was live (gate hold or long agent run); `missed` = fire time passed while no run could
  be attributed (observed server gap); `unknown` = no run and no retained fire entry (cannot classify).
- **Waiting classification:** human hold is an open or decided Argos gate on the run (`tick:1`, decision `later`);
  wait duration is `decidedAt - createdAt` (or measurement instant `- createdAt` while pending). A gate holds the
  whole repo run because the schedule has `overlap: skip`. Long agent/sync work is classified separately as
  agent overlap, not human wait. `pre` polling (up to 12 min waiting for a blocking build) is reported separately.
- **Eligibility classification (`independent eligible missed PR`):** a non-draft PR targeting `develop` in the repo
  that is not one of the PRs named by the open human keys and would be eligible for a merge-loop action
  (merge/check/sync/re-pin/bot) while the engine run is held. Drafts, parked/held PRs and PRs requiring a human
  (over size gate, `test-audit/*`) are not counted as independent eligible; they are part of the gate's own work.
- **Runs/PR:** total engine runs and agent-spawning runs divided by distinct non-merged/merged PRs observed in the
  retained window, defined below; no inference from `completed` run status to `merged`.

### 1.2 Evidence actually retained by the CLI

| Source | Retained span | Limit | Missing in 7-day window |
|---|---|---|---|
| `argos schedule show va-merge-loop-engine --json` (`fires`) | 2026-12-15 09:00–2026-12-16 12:00 UTC = **55 due instants** (50 stored entries: 1 collapsed `missed count: 6` plus a same-`fireAt` overlap entry) | 50 fire entries | 2026-12-09 12:00–2026-12-15 09:00 |
| `argos ls` / `argos status` (`va-merge-loop-engine`) | **96 runs**, first starts 2026-12-13 09:00 UTC, last starts 2026-12-16 02:00 UTC; 12 unknown gaps through 2026-12-16 12:00 = **151 due instants** | `keep: 96` | 2026-12-09 12:00–2026-12-13 09:00 |
| Bitbucket GET PR metadata | current OPEN + MERGED/DECLINED filtered `updated_on` in last 7 days | current read model; no full event history | historical approval/pipeline state for every fire not queried |

Consequence: **185/336 full-window instants (55.1%) have no retained Argos run/fire evidence**, and a further 12
instants inside the retained run window are unclassified (12 + 185 = 197/336 = 58.6% missing/unknown). Every
number below is labelled with the interval it covers. Earlier data was not recovered from SQLite or logs.

### 1.3 Measured results

**A. Fire log window — 55 due instants, 2026-12-15 09:00–2026-12-16 12:00 UTC (27 h):**

| Status | Instants | Share | Attribution |
|---|---:|---:|---|
| `started` | 20 | 36.4% | new run created |
| `skipped_overlap` | 29 | 52.7% | all 29 human gate holds: 9 on one decided gate, 20 on the pending gate |
| `missed` | 6 | 10.9% | server gap 20:30–23:00 while the decided gate was still pending (`catch_up` recorded `missed`, count 6) |
| agent overlap | 0 | 0% | no long agent run in this 27 h |
| unknown | 0 | 0% | — |

In this window **52.7% of due fires were skipped for waiting and 100% of overlap skips were human gates**; a further
10.9% missed the server while a human gate was open.

**B. Retained run window — 151 due instants, 2026-12-13 09:00–2026-12-16 12:00 UTC (75 h):**

| Cause | Instants | Share | Evidence |
|---|---:|---:|---|
| `started` runs | 96 | 63.6% | 96 retained run records (`95 completed`, `1 waiting`) |
| gate hold — `skipped_overlap` | 30 | 19.9% | 1 (gate G1) + 9 (G3) + 20 (G4), from gate intervals and fire log |
| gate hold — `missed` during hold | 6 | 4.0% | 6 collapsed missed instants during G3 (server gap) |
| long agent run — `skipped_overlap` | 7 | 4.6% | run starting 12-14 22:00, tick 216.8 min, live through 12-15 01:51 |
| unknown / no retained fire entry | 12 | 7.9% | 12-13 17:30–23:00; no gate or agent span, fire log capped away; cannot classify |
| **total** | **151** | **100%** | 96 started + 55 non-starts |

Non-starts during gates (including six missed, not caused by waiting) = **36 (23.8% of due instants; 65.5% of non-starts)**; total overlap skips = 37
(24.5%), including the 7 agent-overlap skips. The 12 unknown instants could be missed/paused/skipped; they are not
counted as wait.

**C. Human gate holds (all 4 gates present in retained runs):**

| Gate | Open (UTC) | Closed (UTC) | Duration | Decision | Overlap/missed during hold |
|---|---:|---:|---:|---|---|
| G1 (build-red key) | 12-14 03:14 | 12-14 03:40 | 26 m | `later` | 1 skipped (03:30) |
| G2 (approve key) | 12-14 16:01 | 12-14 16:04 | 3 m | `later` | 0 |
| G3 (approve key) | 12-15 16:31 | 12-16 00:21 | 7 h 50 m | `later` | 9 skipped + 6 missed during server gap |
| G4 (2 approve keys: one over-size PR needing split/approve, one `test-audit` branch needing human approve) | 12-16 02:01 | still pending at 12:05 | **10 h 04 m ongoing** | pending | 20 skipped so far |
| **completed waits** | | | **8 h 19 m total** (median 26 m, max 7 h 50 m) | | |
| **observed open wait incl. pending** | | | **18 h 23 m** | | |

Gate holds are the dominant observed cost: G3 and G4 alone account for ~18 h of open hold and 35 non-start instants
(29 overlap skips + 6 missed), out of 151 in the retained window.

**D. `pre` wait (non-agent waiting for a blocking build):** across the 96 retained runs, `pre` duration totals
**60.2 min**, median **0.45 min**, 94 runs ≤ 1 min, 1 run 1–3 min, 1 run 15 min (12 min polling for a blocking build
before a 216.8 min tick). 85/96 runs (88.5%) ended after `pre` with no agent; 11/96 (11.5%) spawned an agent
(6 `tick` completed, 4 `tick-sync` completed, 1 `tick` waiting at the pending gate).

**E. PR population and independent eligible missed PRs (read-only Bitbucket GET):**

- **Full 7-day PR metadata:** 14 develop-targeting PRs merged in the window (all `updated_on` from 12-11 02:31 to
  12-14 15:01 UTC); **0 merges from 12-14 15:01 through 12-16 12:05 UTC (2 d 21 h)**; 0 declined. 11 PRs are open
  now: 9 drafts (4 targeting `develop`, 5 stacked on draft/feature destinations), and 2 non-draft `develop` PRs,
  **both already under human keys** — one over the bot size gate (human approve/split required), one on a
  `test-audit/*` branch (human approval always required, bot approval later at 12-16 01:43). No other non-draft
  `develop` PR is open.
- **During every observed hold (G1–G4 and the 216.8 min agent run):** the only non-draft `develop` PRs were the PRs
  themselves under human keys or just-merged/just-opened PRs listed above; all others were drafts or non-develop
  stack PRs. **Observed independent eligible missed PRs = 0.** Caveat: the `test-audit` PR is itself listed by the
  pending gate, so its check/build work is same-item, not an independent PR; and the missing 58.6% window could
  contain misses that cannot be measured from retained data.
- **Retained-window PRs/runs:** 9 develop-targeting PRs observed (3 merged on 12-14 + 6 currently open to develop)
  plus 5 open draft stack PRs = 14 distinct PRs observed. 96 total runs / 9 develop-targeting PRs = **10.7 runs/PR**
  (85 pre-only and 11 agent runs → 1.2 agent runs/PR); over all 14 observed PRs = 6.9 runs/PR. Full 7-day
  runs/PR is **not derivable** because 11 of the 14 week merges predate retained run coverage; do not extrapolate.

### 1.4 Missing evidence and hypotheses

Missing evidence:
1. Argos run index `keep: 96` and schedule fire log cap 50 retain only ~75 h of run starts and ~27 h of fires;
   the first 4 d 17 h (185/336 instants) of the 7-day window has no CLI evidence. SQLite was not opened and no
   `serve.log` exists on the live host.
2. The 12 instants on 12-13 17:30–23:00 have no retained run or fire entry and cannot be attributed (server pause,
   missed catch-up, or skip).
3. PR metadata is a current/last-updated read, not a full historical pipeline/approval timeline; exact eligibility of
   every PR at each historical fire cannot be replayed from it. There is no operation journal for comment/merge/CI
   actions, so lost-reply or manual writes cannot be counted.
4. The 7-day window includes 11 merges that happened before retained runs; `completed` runs were never used as a
   merge proxy.

Hypotheses to test in shadow (≥7 days, Phase 3):
- **H1 (confirmed cost, present):** repo-wide gates under `overlap: skip` cost wall time and fire slots; 52.7% of
  due fires in the 27 h log were human-gate skips and 2 long gates held ~18 h. The current gate is coarser than
  item scope: one repo run holds all repo PRs.
- **H2 (unproven, observed 0):** whether independent eligible PRs are actually delayed by those holds. The observed
  sample had 0 independent eligible PRs because work was mostly drafts, stacked drafts, or the same human-required
  PRs; the missing window prevents a negative conclusion.
- **H3 (structural, separate from H2):** writer contention is real (shared `va/*` checkouts, `current.json` /
  ledger / report state, workspace runners, manual scripts bypassing locks), and merge/comment operations lack
  service-side expected-version/head preconditions and idempotency keys (see §2).

**Phase 0 gate recommendation: shadow-only.** A measurable coordination cost exists in wall-clock/fire slots, but
the independent-PR impact is not demonstrated and 58.6% of the 7-day window is missing/unknown. Do not enable a
dispatch pipeline, writer changes, or canary from this baseline; proceed only to read-only shadow measurement
(Phase 3) and re-measure a complete 7-day baseline before considering active dispatch. Any policy claiming item
scope must first prove independent work; all human-required reports today are repo-wide at runtime.

## 2. Writer inventory

### 2.1 Resource canonicalization and aliases

Canonical resource keys should be host-wide, not per schedule/namespace. Alias map observed today:

| Canonical resource (recommended) | Observed aliases / spellings | Notes |
|---|---|---|
| `repo:<repo>` (one of engine/lib-form/mod-emr/acute) | `checkout:va/<repo>`, `playbook:va-merge-loop-<suffix>`, `schedule:va-merge-loop-<suffix>`, `<repo>` (`va-form-engine` etc.) | shared checkout, local git refs/index, fetch lock, build/node_modules and dev-integration branch |
| `pr:<repo>:<id>` | `bitbucket:pullrequest:<repo>:<id>`, `<repo>#<id>`, human key with `@<head12>` | identity must include repo + PR number + revision/head; no branch name or head as identity |
| `pin:<dependent>:<file>` | `ci/va-form-engine-ref`, `ci/va-lib-form-ref` in dependent repos | points to a sibling commit/branch; cross-repo alias to `commit-target:<sibling>` |
| `state:va-bot-fix:current.json` | `$HOME/.local/state/va-bot-fix/current.json`, `$HOME/.local/state/va-bot-fix/{result,wait,session,snapshot}.json` | one active PR for the whole writer |
| `state:va-impl:current.json` | `$HOME/.local/state/va-impl/current.json`, `ledger.json`, `ledger.lock` | one active spec for the whole writer; not a named writer but shares checkout/runner |
| `state:va-merge-loop:human:<repo>` | `$HOME/.local/state/va-merge-loop/human-<repo>.json`, `<repo>.fetch.lock` | shared across all PRs of one repo |
| `state:va-dev-sync:lock` | `$HOME/.local/state/va-dev-sync/lock` (`pid` file), `report`, `health.json`, `last.log`, `last-hour`, `dev-integration.auto.conf` | one sync tick across all repos/branches; advisory local lock |
| `state:workspace:reports` | `<workspace>/reports/va-bot-fix/ledger.json`, `<workspace>/reports/va-impl/ledger.json`, `<workspace>/issues/` | committed to the shared workspace checkout; dedicated per writer files but same repo working tree |
| `workspace:runners` | self-hosted pipeline runners (`runner-offline` key) and CI pipelines/pins | workspace-level, not PR/item-level |
| `pr:va-form-engine:101` | `item:item-a` (synthetic fixture aliases only) | fixture uses synthetic repo/PR IDs; never real PR numbers |

**Independence caution:** `va-bot-fix` has one `current.json` and picks one PR globally; `va-spec-impl` has one
`current.json` and one spec globally; `human-<repo>.json` is shared by all PRs of a repo; `va-dev-sync` has one lock
and report across all repos; all writers share the workspace checkout/runner and at least the `va/*` checkouts.
Therefore two PRs are **not** independent merely because they have different PR numbers or repos if they share any
of these keys/files/checkouts; the fixture encodes checkout contention on `repo:repo-alpha`.

### 2.2 `va-merge-loop` (family; engine/lib-form/mod-emr/acute aliases)

| Aspect | Inventory |
|---|---|
| **Aliases / entry points** | Playbooks/schedules `va-merge-loop-{engine,lib-form,mod-emr,acute}` (one repo each; acute currently paused); scripts `scripts/va-merge-loop/{pre,tick,check,merge,pins,repin,human,common}.py`; step `pre` script wrapper `.argos/scripts/vml-pre-<repo>.sh`; executor `hc`; templates `claude-sonnet-high` / `claude-opus-xhigh`; `TICK.md` read at tick time. |
| **True resources** | `repo:<repo>` checkout (`va/<repo>`), local git refs/objects/index/fetch lock, Bitbucket PR/head/review/approval/CI pipeline/comment/merge/merge_commit state, dependent `ci/*-ref` pin files, workspace self-hosted runners, `state:va-merge-loop:human:<repo>`, Argos run/gate state, temp worktrees/archives under `/var/tmp/merge-loop.*`. |
| **Launch paths** | Cron due fire (`schedule` `overlap: skip`, `catch-up: 0`), `argos schedule run`, direct `argos run va-merge-loop-<repo>` (manual/agent), gate `Rerun now` (`goto: tick`/`tick-sync`), `argos retry`, `argos fork`, and manual invocation of any `scripts/va-merge-loop/*.py` script by a person/agent. All bypass any host claim/lock. |
| **Stopped signal** | `argos status`/`argos ls` run terminal (`completed/failed/cancelled`) and `liveRunId` terminal/removed; no live `argos-*` hc terminal (agent step killed/archived by hc adapter), script child process group killed on abort/deadline; no pending gate. **Caveat:** run terminal/cancel does not prove an in-flight `bitbucket-cli`/`git` request stopped or was not applied; manual script invocations have no Argos run record and only operator/`ps`/process-exit confirmation. |
| **Preconditions / reconciliation** | `merge.py` re-reads PR state/head and remote branch tip before POST, but the merge API body has no expected-head/version precondition; Bitbucket approval/merge-check rules are the only service-side gates. `repin.py`/sync `git push` are fast-forward ref updates (remote rejects non-ff). `check.py` verifies remote branch tip equals PR head and checks existing builds, but pipeline POST/ping comment have no idempotency key. `merge.py` polls up to 5 min and tells operator to `git ls-remote` on exit 3 before retry; `pins.py` recomputes from all repo refs; `human.py` reads `argos ls` gates; `tick.py` re-reads Bitbucket and local refs every tick. Locks are local `flock` per-repo fetch only, not a host-wide claim. Reconciliation: re-read Bitbucket PR/pipeline/comment state + `git ls-remote`/`git fetch` + Argos run/gate; cancel is a stop request, not proof. |
| **History / state** | No operation journal in Argos; `human.py` state keeps first/reported/seen per key; `merge.py`/`check.py`/`repin.py` actions are visible only in Bitbucket and agent summary, not per-impact checkpoints. |

### 2.3 `va-bot-fix`

| Aspect | Inventory |
|---|---|
| **Aliases / entry points** | Playbook/schedule `va-bot-fix` (hourly `:15`, `overlap: skip`, `keep: 48`); scripts `.argos/scripts/vbf-{pick,fix,wait,finish,commit}.sh` around `.argos/scripts/va-bot-fix.py` (`pick|fix|wait|finish|status|reset|skip`); interactive Claude session in hc terminal `vbf-<repo>-<id>`; worktree `$HOME/code/agent-workspace/va-bot-fix/<repo>-<id>`; ledger `reports/va-bot-fix/ledger.json`; state `$HOME/.local/state/va-bot-fix/{current,result,wait,session,snapshot}.json`. |
| **True resources** | `pr:<repo>:<id>` branch/head and its worktree; Bitbucket PR comments/reviews/approval state; repo package deps/node_modules via checkout; shared workspace repo checkout (ledger commit); `state:va-bot-fix:current.json` (single PR globally); `state:va-dev-sync:lock` (waits for sync before pick); hc terminals (`vbf-*`); git remote branch updates (`git push`). |
| **Launch paths** | Cron hourly, `argos schedule run va-bot-fix`, direct `argos run`, `argos retry`/`fork`; manual `va-bot-fix.py reset/skip/status` mutates ledger directly; person may type into `hc attach vbf-*` or use `hc send`. Agent session may run `bitbucket-cli` push/comment operations. |
| **Stopped signal** | Run terminal in Argos; `hc get vbf-<repo>-<id>` live state gone (`finish` calls `hc kill/rm`; next `pick` kills leftover `vbf-*` live terminals); Claude process gone; ledger terminal status (`approved`, `handed_off`, `user_skip`, `closed`, etc.); `current.json`/`result.json` removed or updated. **Gap:** a crash can leave a live `vbf-*` terminal and ledger status `fixing`; next pick cleans terminals but history of pushes/comments is only in Bitbucket. `reset`/`skip` have no run record. |
| **Preconditions / reconciliation** | `pick` checks sync lock, open PR author/draft/bot reviewer/review-on-head/conflicts/ledger status, then writes `current.json`, `snapshot.json`, ledger atomically; `wait` polls bot review and mentions bot once (`BOT_MENTION`) with no idempotency key; `finish` guards dev-server checkouts against snapshot and closes the hc terminal. The interactive session is instructed not to force-push and to check PR/head before push, but the script does not enforce a remote expected-head/version precondition for pushes, comments, or replies. Reconciliation: re-read Bitbucket PR head, review, comments and `ledger.json`/state; human question is an hc `blocked` status + macOS notification (no durable Argos gate; unanswered → Esc/handoff), scope one PR/session. |

### 2.4 `va-dev-sync`

| Aspect | Inventory |
|---|---|
| **Aliases / entry points** | Playbook/schedule `va-dev-sync` (cron `0 7-23 * * *`, `overlap: skip`, `keep: 48`); scripts `.argos/scripts/va-dev-sync.sh`, `va-dev-resolve.sh`/`.py`, `va-dev-restart.sh`, `scripts/dev-integration.sh`, `dev-integration-discover.py`, `dev-integration-pins.py`, `dev-integration-health.py`, `dev-integration-board.py`, `dev-integration.conf`, `dev-integration.exclude`; hc terminals `dev-<repo>`, `va-dev-board`, resolve session terminal; local branch `dev/integration` in each `va/<repo>` checkout; state `$HOME/.local/state/va-dev-sync/*`. |
| **True resources** | Every `va/<repo>` dev-server checkout (`dev/integration` local branch, working tree, index, refs, `node_modules`, build artifacts), shared `va-main`/module checkouts and dev-server processes/ports, temp worktrees `/var/tmp/dev-integration-wt.*` and `/var/tmp/va-dev-resolve`, `state:va-dev-sync:lock`, `report`, `health.json`, `last.log`, `last-hour`, board/resolver terminals. Shares `repo:<repo>` checkout with merge loop/manual git and runner/network. |
| **Launch paths** | Cron hourly 07–23 local, `argos schedule run va-dev-sync`, direct `argos run`, `argos retry`/`fork`; manual `scripts/dev-integration.sh [--build]`, `dev-integration-board.py`, `va-dev-resolve.py queue/status`, `dev-integration-pins.py`, or direct `va-dev-*` scripts. Manual invocations can bypass the sync lock. |
| **Stopped signal** | Run terminal in Argos; `state:va-dev-sync:lock` directory absent or `pid` in it not alive (`kill -0`), `report`/`health.json`/`last.log` timestamps; no running sync/resolve/restart/test process; dev-server terminals `dev-<repo>` are long-lived servers, not the writer stop signal; build/restart helper marker file `dev-servers-busy` (wait up to 30 min). **Gap:** crash can leave stale lock dir with dead pid, temporary worktrees, or a merge/index lock in a checkout; next run cleans lock/worktrees but verification must inspect `git status`, `git worktree list`, index.lock and dev server ports. |
| **Preconditions / reconciliation** | Advisory mkdir lock with pid file (`dev-integration.sh` can be called directly; lock held by outer sync/resolve paths), retries transient git `index.lock`; requires checkout on `dev/integration` branch; no remote push/write (local branch commits only); restart waits for `dev-servers-busy` and checks ports. No service-side precondition; reconcile via `last.log`, `report`, `health.json`, `git status`/`git worktree list`, and checking dev-server terminals. Human answer via resolver/board hc `blocked`/queue state, no durable Argos gate; scope one branch/session or repo dev-server health. |

### 2.5 Manual scripts / direct operator and agent actions

| Aspect | Inventory |
|---|---|
| **Aliases / entry points** | Direct `python3 -I scripts/va-merge-loop/{tick,check,merge,pins,repin,human}.py` (TICK.md's documented tool list), `.argos/scripts/va-bot-fix.py reset|skip|status`, `.argos/scripts/va-dev-resolve.py queue|status`, `scripts/dev-integration*.{sh,py}`, `bitbucket-cli` manual comment/PR edit/merge, `git fetch/push/merge/worktree/branch -d`, `argos run`/`schedule run`/`retry`/`fork`/`decide`, `hc send`/`attach`, editing `TICK.md`/scripts/playbooks (unpinned files apply next read; `.sh` scripts are pinned and fail `script_changed`). Other enabled schedules (e.g. `va-spec-impl`, `test-audit`, `va-parity-audit`, `gate-resolver`) are outside the four named writers but share workspace repo/checkouts/runner and must be included before any active canary. |
| **True resources** | Same PRs, checkouts, pinned branches, workspace runners, `reports/` ledger commits, `issues/`, `va/*` dev checkouts, `current.json` writer states, hc terminals and Git refs; no host-wide claim/lock except the dev-sync lock checked by some writers. |
| **Launch paths** | Operator shell, agent Bash, direct CLI/host calls; no durable run/task for scripts; Argos CLI-launched runs have normal run records; sub-playbook/after-task/direct `argos run` bypass coordination guards by construction in v1. |
| **Stopped signal** | Process exit/operator confirmation and `ps`/open-file check; if launched through Argos, run terminal as above; plants can leave git locks/index.lock, pending API operations or pushed refs. There is no durable operation/claim journal for manual scripts; cancel of an Argos run does not prove an external API request stopped. |
| **Preconditions / reconciliation** | Git fast-forward push rejects non-ff; scripts pre-read PR/head/remote branch for merge, check, repin; Bitbucket merge/comment/pipeline APIs expose no Argos-facing expected-version/precondition/idempotency key; no API precondition guarantees a manual action cannot race. Reconcile via `git ls-remote`/`git fetch`, Bitbucket PR/pipeline/comment reads, `argos status`/`ls`, ledger/report/health files. Pause/drain must cover manual commands and agent-issued `bitbucket-cli` too; operator verification is required before resuming. |

### 2.6 Human key scopes (FR4 / ADR 02)

`human.py` validates keys and shares one Argos gate **per repo run** across every PR in the repo; the intended
per-key scope below is not enforced today (the gate blocks the whole repo schedule). "Fallback" is the conservative
scope when the root cause is not proven (FR3: only clear `human_required` narrows to item; unknown blocks repo).

| Key pattern | Source / meaning | Intended scope | Conservative fallback |
|---|---|---|---|
| `approve:#<pr>@<head12>` | over bot size gate or `test-audit/*`; human Approve/merge decision | item/PR+head | item; if cause shared pin/checkout → repo |
| `bot-stuck:#<pr>@<head12>` | in-flight bot not Approve on head (>30 min, or va-bot-fix handed off) | item/PR+head | item (same PR's bot only) |
| `bot-silent:#<pr>@<head12>` | bot reviewer silent >60 min after ping | item/PR+head | item |
| `build-red:#<pr>@<head12>` | CI failure / still red after 2 reruns | item/PR+head if PR-local | repo if shared pin/runner/root cause unproven |
| `local-check:#<pr>@<head12>` | local merge-result check failed (not environment) | item/PR+head if PR-local | repo if shared pin/root cause unproven |
| `conflict:#<pr>@<head12>` | conflict loop cannot resolve, or child not synced | item/PR+head | item; if stack/pin affects children → repo |
| `sibling-clone:#<pr>@<head12>` | CI cannot clone sibling at pin (`ci/*-ref` commit gone) | cross-repo (PR + sibling pin/branch) | block dependent repo and sibling pin/branch until reconciled |
| `orphan-pin:<where>:<file>=<sha10>` | pin points to commit in no PR branch; requires person | cross-repo | block both dependent repo and sibling target |
| `pipeline-hung:#<build>` | blocking pipeline stuck unusually long | repo (pipeline queue) | repo; if shared runner/workspace → cross-repo |
| `runner-offline` | self-hosted runner offline (workspace runners) | cross-repo / workspace-wide | block all workspace repos using the runner, not one item |
| `other:<slug>` | anything else | unknown | repo-wide (cross-repo if context spans repos); never default to item |

Additional human interactions outside `human.py`: `va-bot-fix` hc `blocked` question (macOS notification, scope one
PR/session, no Argos gate), `va-dev-sync` resolver/board queue (scope one branch/repo dev-server health, no Argos
gate). `va-spec-impl` is not an approved writer for this pilot but has analogous current/ledger/human interaction;
leave it outside any active claim until approved.

### 2.7 Stop-signal and precondition gaps to close before any active phase

1. **Manual writers have no durable stop signal:** direct scripts, `git`, `bitbucket-cli`, `hc send` and ledger
   edits can race Argos writers without a claim; freeze/pause them (including agent-issued Bitbucket writes) and
   verify with operator attestation + `git ls-remote`/PR readback.
2. **API operations lack service-side preconditions/idempotency in scripts:** merge/comment/pipeline-start/PR edit
   prechecks are local reads with a race window; only git fast-forward push is server-rejected. Any active dispatcher
   must persist intent and reconcile unknown outcomes before retry; do not claim exactly-once.
3. **Advisory local locks are not host-wide claims:** `fetch_lock`, `human-<repo>.json`, `va-dev-sync/lock`,
   `current.json` are per writer/repo/run and do not cover all writers; `repo:*`/checkout/pin/runner aliases above
   must be locked together (no partial locks) and a crash must be recoverable before releasing.
4. **Cancel is not proof of stopped:** hc terminals (`vbf-*`, `dev-*`, resolver), child scripts and remote API calls
   can outlive a cancelled run; reconciliation must confirm writer stopped and operation outcome before unlocking.

## 3. Synthetic fixture

File: `packages/core/test/fixtures/coordination/pilot.json` (schema version 1, `synthetic: true`).
Policy: `pilot-pr-check-v1`, repo `repo-alpha`, stages `inspect` (`inspection_ok`) → `verify` (requires
`inspection_ok`, provides `checks_verified`), goal `checks_verified`; `policyHash` is sha256 of canonical policy
JSON (`e6c6977b...`). No real identifiers, PR numbers, tokens, titles, prompts, diffs, or API responses.

Top-level keys: `schemaVersion`, `kind`, `synthetic`, `redaction`, `notes`, `policy`, `policyHash`,
`resourceAliases`, `dependencyFact`, `headHistory`, `evidence`, `observations`, `operations`, `claims`, `scenarios`.

Coverage map:

| Requirement | Scenario / data |
|---|---|
| A waits for human; B independent; C needs A merge | `A_waiting_human`, `B_independent_eligible`, `C_needs_A_merge`, `C_after_A_merged`; `dependencyFact` (`merged` external adapter; `checks_verified`/`done` not sufficient); `headHistory` + item dependencies |
| Two PRs/workflows share a checkout (no partial lock) | `checkout_contention`, `claim-a-held` on `repo:repo-alpha`, `resourceAliases`; expected `resource_busy`, `claimsAfter`, `tasksCreated: 0` |
| Head changes H1 → H2 → H1 | `headHistory` (rev-b-1/h1/epoch1 → rev-b-2/h2/epoch2 → rev-b-3/h1/epoch3), `obs-b-head-h2`, `obs-b-head-h1-return`, `head_H1_H2_H1_stale` |
| CI revoked | `ev-b-ci-approved-r1`/`ev-b-checks-r1` invalidated by `obs-b-ci-revoke-1`; `ev-b-ci-approved-r3`/`ev-b-checks-r3` revoked by `obs-b-ci-revoke-2` with epoch 4; `ci_revoked` |
| API failure | `obs-api-error` (`api_error`, `outcome: unknown`), `op-b-comment-unknown` (`status: unknown`), `claim-b-quarantine` (`quarantined`, `writer_unknown`), `api_failure`; no evidence, no PR-missing, no goal-done |
| inspect → verify goal `checks_verified` | `inspect_then_verify_goal` sequence and `ev-a-inspect`/`ev-a-checks`; goal satisfied without `merged` |
| Wrong-subject fact cannot open another PR | `cross_subject_evidence` (`ev-b-inspect-r1` vs `item-a` → `missing_evidence`) |

## 4. Verification and carry-forward

- `node -e "JSON.parse(require('fs').readFileSync('packages/core/test/fixtures/coordination/pilot.json','utf8'))"`
  parses the fixture.
- `git diff --check` passes; only this doc and the fixture are added; the pre-existing dirty
  `scripts/local-restart.sh` is left untouched.
- No tests, source files, production code, schedules, PRs, cron, SQLite, restarts, staging, commits or branches were
  touched.

Carry forward to Phase 1/3:
- Phase 1 can consume `policy`/`policyHash`/`resourceAliases`/`evidence`/`observations`/`claims`/`operations`/
  `scenarios` for pure evaluator truth tables; the expected reason shapes in the fixture are illustrative and should
  be pinned by Phase 1 tests rather than treated as an existing schema.
- Phase 2 must prove single-transaction claim + run creation (`RunStartPort.commitInTx`) and recovery before active;
  Phase 3 shadow must run ≥7 days with full retention (avoid `keep: 96`/50-fire cap loss) and compare every
  eligibility decision; if shadow shows no independent eligible PR blocking, stay at shadow/report and do not build
  an active dispatch path.
- Before any canary: pause/drain every writer in §2, reconcile open human keys/operations, verify stopped signals,
  and keep manual/agent-issued Bitbucket writes inside the freeze.
