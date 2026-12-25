# Argos v2 Phase 6 writable-workers evidence (W01–W11 gate)

2026-12-25 · Baseline commits `eadd829` (Phase 5 history) and `8854ad0` (Phase 6) plus uncommitted
Phase 6/7 working-tree changes (no commit, stage, stash, push, branch, tag, release or publication
was performed). Plan: `docs/01_impl_writable_workers.md` Phases 6–7 (untracked plan file untouched).
Source contract: `~/Documents/argos-v2-writable-workers.md`. Phase 7 evidence and exact commands
are recorded in `docs/v2-release-evidence.md`.

**Gate status:** W01–W11 automated evidence **PASS** on this host. Phase 7 (2026-12-25) enabled
`shared-checkout` for `hc` under an exact admitted exclusive owner/lease/generation check and added
real `hc` 0.1.23 **W12** writer/reader evidence on macOS and Linux Orb; production `hc` still keeps
`enforcesReadOnly: false` and `enforcesWorktreeIsolation: false`, still refuses
`isolated-worktree`, and no Claude permission switches/Herdr changes were made. See
`docs/v2-release-evidence.md` for the Phase 7 candidate commands, platform matrix and W12 results.
**No release, `/impl` rollout, pilot execution or publication is authorized by this record.**

## Environment and exact commands

- Host: macOS `Darwin 27.0.0` arm64, Node `v26.12.1`, npm `11.20.0`, baseline `eadd829`.
- All fixtures/homes/temp Git repositories were fresh private disposable paths; no user home,
  real v1/v2 state, real hc core/session/socket or network service was accessed. Fake hc ports and
  in-process doubles only; production hc capability and launch guard were not enabled.

| Command | Observed result |
|---|---|
| `npm run build` | PASS (clean-dist + `tsc -b`; CLI bin executable) |
| `npm test` | PASS — 30 files / 292 tests, 1.76 s (process-free) |
| `npm run typecheck` | PASS — `tsc -b` + all workspace test graphs, no diagnostics |
| `npm run test:e2e` | PASS — 23 files / 233 tests, 565.44 s (includes Phase 6 real daemon/CLI test) |
| `git diff --check` | PASS — no whitespace errors |
| `git diff --quiet -- packages/core/src/v2/adapters/hc.ts packages/core/test/v2/hc.test.ts packages/core/test/e2e/v2/hc.real.ts packages/core/test/e2e/v2/hc-worker.test.ts` | PASS (exit 0, hc unchanged read-only; `accessModes: Object.freeze(["read-only"] as const)`) |

Targeted Phase 6 commands also passed:
`npx vitest run --project core packages/core/test/v2/checkout-acknowledge.test.ts` (4 tests) and
`npx vitest run --project cli packages/cli/test/v2/checkout.test.ts` (4 tests).

## Acceptance test evidence

Test names below are exact `it(...)`/describe names in the current tree. `test/v2` files run in
`npm test`; `test/e2e/v2` files run in `npm run test:e2e`.

| ID | Required observation | Exact tests (file) and observed evidence |
|---|---|---|
| W01 | Existing review/old replay fixture: no new grant, hash drift or relaunch | `packages/core/test/v2/writable-workers.test.ts`: “keeps the captured old artifact, receipt digest and history bytes unchanged”, “normalizes omitted and explicit read-only to the old bytes and rejects malformed intents”, “carries non-default intent and normalizes read-only in history and bridge decoding”, “diverges before emitting commands when root or branch intent changes on replay”. `packages/core/test/e2e/v2/writable-workers.test.ts`: “W01/W04 offline CLI validate accepts old review and new writable syntax without a home and refuses invalid modes”, “replays captured legacy completed and unfinished fixtures with identical hashes and zero relaunch”, “reopens a legacy completed run with identical hashes and zero launches, and restarts an unfinished reader once”. `packages/core/test/v2/checkout.test.ts`: “keeps every legacy owner on its old path key without inferring identity from the current path”, “bars writers and holds successors for an unchanged legacy path until verified cleanup drains it”. No hash drift, grant change or extra launch observed. |
| W02 | Writer under read-only denied; queued grant revocation denied before launch | `packages/core/test/v2/writable-workers.test.ts`: “W02/W04 denies writer and isolation requests under read-only or shared policies with zero launches”, “resolves every policy grant and call intent exactly per the specification table”, “table-tests frozen/current combinations, expansion denial and missing fields”, “reauthorizes after a wait and immediately before the launch fence, denying revoked writers with zero launches”. `packages/core/test/v2/checkout-queue.test.ts`: “W02 denies a queued writer after revocation before launch and removes its waiting request”. Zero launches on all denials; waiting request removed. |
| W03 | Shared policy enabled + omitted call stays reader; hc writer still closed | `packages/core/test/v2/writable-workers.test.ts`: “W03 keeps omitted/read-only calls readers and passes exact shared mode to a capable adapter”, “resolves mixed parallel branches independently with exact requested modes and no group mode”. `packages/core/test/e2e/v2/writable-workers.test.ts`: “W03 enables shared-checkout policy while omitted-call workflows remain readers and hc keeps shared writers closed”. Omitted/read-only attempts stay `read-only`; production hc test adapter sees zero shared writer launches and remains `write_mode_unsupported`. |
| W04 | Unknown/isolated explicit rejection without fallback | `packages/core/test/v2/writable-workers.test.ts`: “W02/W04 denies writer and isolation requests under read-only or shared policies with zero launches”, “checks adapter capabilities separately from policy denial and fails closed on missing capabilities”. `packages/core/test/e2e/v2/writable-workers.test.ts`: “W01/W04 offline CLI validate accepts old review and new writable syntax without a home and refuses invalid modes”, “W04 fails closed before launch on unsupported writable intents without fallback”, “rejects a mismatched frozen runtime with version_incompatible per the host contract”. Explicit rejection, zero fallback launches. |
| W05 | Same checkout via root, subdirectory and symlink has at most one active writer and zero overlapping readers | `packages/core/test/v2/checkout.test.ts`: “canonicalizes aliases/nested cwds onto one worktree key and keeps distinct linked worktrees separate”, “keeps the authorized real project as cwd while keying aliases and nested cwds by worktree”, “rejects uncertain lookup failures at admission without paths or fallback reader keys”, “rejects an identity that changes during admission before any run is created”, “suspends a changed checkout identity immediately before launch with zero launches”, “never overlaps writers addressed through root, subdirectory or symlink aliases”. `packages/core/test/v2/checkout-queue.test.ts`: “W05 serializes writers through root, subdirectory and symlink aliases with one active owner”. `packages/core/test/e2e/v2/checkout.test.ts`: “resolves worktree top across aliases/nested cwd, keeps linked worktrees distinct and proves non-Git”, “fails closed on malformed metadata and detects changed checkout identity”, “stores the canonical worktree key at admission while retaining the authorized real cwd”. Observed max one active writer, zero reader/writer overlap, canonical key retained. |
| W06 | Two readers overlap; queued writer precedes late reader (runs, branches, restart) | `packages/core/test/v2/checkout-queue.test.ts`: “W06 runs readers together, then the queued writer before the late reader across runs”, “W06 executes a reader batch, queued writer and late reader in branch order”, “preserves ticket order across restart so the queued writer precedes a late reader”, “atomically removes a cancelled queue head and cancelled queued branches”, “removes an expired queued waiter and wakes later work without launching it”, “saturates home capacity without charging waiting slots and wakes the oldest request”, “regression: retry waits with no slot or extra attempt behind an older writer under saturated capacity”. Observed overlapping reader batch then writer before late reader; waiting consumes neither attempt nor slot. |
| W07 | Workers on distinct checkouts overlap within budgets | `packages/core/test/v2/checkout.test.ts`: “allows distinct linked worktrees to run shared writers concurrently”. `packages/core/test/v2/checkout-queue.test.ts`: “W07 overlaps writers on distinct checkouts without blocking each other”. `packages/core/test/e2e/v2/checkout.test.ts` linked-worktree coverage. Observed two distinct checkout owners overlap; no false cross-key blocking. |
| W08 | Kill after launch before receipt: recover original or hold, no second launch | `packages/core/test/v2/checkout-recovery.test.ts`: “releases a proven pre-creation failed launch and follows normal writer retry rules”, “retains an ambiguous writer launch as unresolved, suspends without replacement and blocks successors across reopen”, “treats a lost launch with an empty label scan after restart as unresolved and never relaunches”, “keeps a known-handle absent cleanup unresolved with no release or successor launch”, “reconciles a late launch reply after cancellation and ignores stale cleanup callbacks”, “waits for delayed kill confirmation before verified stop, preserving the lease and blocking successors”. `packages/core/test/e2e/v2/checkout-recovery.test.ts`: “kills and reopens at pre-launch, launch-before-receipt and result-before-stop with one writer launch”. `packages/core/test/e2e/v2/vertical.test.ts`: “holds a committed launch crossing with no observed terminal as launch_uncertain across restart and launches nothing” (updated stale expectation to Phase 5 contract). `packages/core/test/e2e/v2/hc-worker.test.ts`: “kills after remote creation before the launch reply, then adopts the unique labelled terminal without a second launch and cleans it up on restart”. Independent ledger shows one launch/adopt or zero replacement launches. |
| W09 | Worker writes file then exits without valid result: marker survives, no auto retry, stale ack fails | `packages/core/test/v2/checkout-recovery.test.ts`: “holds an invalid-output writer for inspection, frees its slot, suppresses retry and preserves its marker across restart”, “holds a timed-out writer without retry, and resume of an uncertain writer adopts/stops once without replacement”, “keeps a delayed writer stop after result readable across cancellation without release until stop verification”. `packages/core/test/e2e/v2/checkout-recovery.test.ts`: “preserves a surviving marker under an inspection hold across daemon death”. Phase 6 acknowledgement: `packages/core/test/v2/checkout-acknowledge.test.ts`: “W09 acknowledges one matching held writer after auth, refuses wrong/stale/duplicate/unverified state, preserves failure/marker and survives reopen”, “W09 refuses acknowledgement for an unverified stop and rejects auth failure without mutation”; `packages/core/test/e2e/v2/checkout-acknowledge.test.ts`: “W09/W10 acknowledges a held writer once, refuses wrong/duplicate/stale requests, wakes a successor and preserves privacy across reopen”; CLI `packages/cli/test/v2/checkout.test.ts`. Marker `survives\n`, failure `invalid_output` / attempt failed intact, retry false, no second launch, wrong checkout/generation/unverified-stop/duplicate/stale refused without mutation. |
| W10 | Cancel writer with delayed stop: successor waits for verified cleanup and required acknowledgement; ack releases only hold and wakes successor | `packages/core/test/v2/checkout-recovery.test.ts`: “serializes a successor behind a cancelled writer's delayed stop and keeps the hold after verified cleanup”, “preserves previously recorded verified stop evidence when a later cleanup reply is unresolved”. `packages/core/test/e2e/v2/checkout-recovery.test.ts`: “delays a cancelled writer stop across daemon death and keeps the hold”. Phase 6 acknowledgement: `packages/core/test/v2/checkout-acknowledge.test.ts`: “W09 refuses acknowledgement for an unverified stop and rejects auth failure without mutation” (cancel/unverified stop refused, then verified cleanup/ack releases and wakes queued successor; stale ack against successor refused), “shows waiting mode/reason and a queued blocker with no assigned attempt, and keeps terminal holds discoverable after reopen”; `packages/core/test/e2e/v2/checkout-acknowledge.test.ts`: “W10 refuses acknowledgement while termination is unverified, then releases the terminal hold after cleanup and restart”. `packages/core/test/e2e/v2/hc-worker.test.ts`: “records explicit unresolved cleanup after cancellation when terminal removal is refused”. Successor launched only after verified termination + matching ack; ack does not retry director reset/clean/commit. |
| W11 | Valid result before exit, restart after settlement: reservation outlives frame; replay starts no new worker | `packages/core/test/v2/checkout-recovery.test.ts`: “keeps ownership when a valid result exists without verified stop, then settles/replays after restart cleanup”, “keeps a delayed writer stop after result readable across cancellation without release until stop verification”. `packages/core/test/e2e/v2/checkout-recovery.test.ts`: “kills and reopens at pre-launch, launch-before-receipt and result-before-stop with one writer launch” (post-settlement replay barrier). `packages/core/test/e2e/v2/vertical.test.ts`: “kills after the first settlement, replays the stored value without relaunch and finishes the second call”. Observed ownership held until verified stop, then saved result replay with ledger count unchanged. |

## Phase 6 visibility, privacy and new interface evidence

- New authenticated RPC method `checkout.acknowledge` (strict protocol params/result, daemon route
  and `V2_WORK_METHODS`) and CLI
  `argos checkout acknowledge --run <id> --attempt <id> --generation <n> --checkout <opaque-id>`.
  Host action is authenticated through the existing admission/authentication gate, re-resolves the
  canonical checkout identity, compares the full current held owner/generation/lease/termination
  proof, records bounded `checkoutAcknowledgement`, releases only the matching hold and wakes
  successors. `request_conflict` (validation exit 2) refuses live/uncertain/mismatched/stale/
  duplicate/already-released owners without mutation.
- Status JSON/human and watch snapshot JSONL/human expose resolved mode, waiting/held state and
  reason, blocking run and attempt when assigned (no blocking attempt/generation for a queued
  blocker), assigned generation, opaque keyed checkout reference (`checkoutPublicRef`, never a
  filesystem path), and `enforcesReadOnly: false` / `enforcesWorktreeIsolation: false`.
  Durable events add `checkout_waiting`, `checkout_held`, `checkout_acknowledged` with bounded
  refs/mode/reason/generation/attempt; terminal holds remain discoverable after daemon restart.
- Tests: `packages/core/test/v2/checkout-acknowledge.test.ts`: “validates the authenticated
  checkout.acknowledge RPC strictly and rejects malformed params or events” (plus the three
  acknowledgement/visibility tests above); `packages/cli/test/v2/checkout.test.ts`: “sends a strict
  checkout.acknowledge call and renders JSON/human success with exit 0”, “validates arguments
  locally with zero daemon calls and maps daemon errors to stable exits”, “projects checkout
  mode, waiting/held reason, blocker, generation, opaque reference and enforcement flags in status
  JSON and human output”, “streams checkout snapshot/event visibility in watch JSONL and human
  forms”.
- Privacy asserted in core/CLI/E2E: no absolute checkout/project path, prompt sentinel, result
  sentinel, diff, secret or replay payload in status/watch/ack events, summaries or errors; event
  retention keeps the terminal-failure reserve.

## Deviations / notes for review

- Baseline `packages/core/test/e2e/v2/vertical.test.ts` contained a stale pre-Phase-5 expectation
  for the `after-intent` crash barrier (it expected two launches and completion after a committed
  launch crossing with no remote terminal). Phase 5 requires `launch_uncertain` suspension with no
  replacement launch; the test was corrected and renamed “holds a committed launch crossing with no
  observed terminal as launch_uncertain across restart and launches nothing”.
- A pre-existing transient status race surfaced in `packages/core/test/e2e/v2/waits.test.ts`: the
  root settle step projected `running` when no pending entry update existed even with only pending
  gates. Phase 6 status visibility requires consistent waiting/held projection; the settle branch
  now derives `deriveActiveRunStatus` (no task/checkpoint semantics changed).
- `packages/core/src/v2/rpc/summary.ts`/protocol add `checkout` diagnostics and optional
  attempt/operation mode/generation/hold fields; legacy histories without them remain valid.
- W12 is intentionally missing (Phase 7): `packages/core/test/e2e/v2/hc.real.ts` and real `hc`
  capability were not changed or run; `HC_BIN=... npm run test:v2:hc` is still the required gate
  before accepting the enabled candidate.

## Phase 7 completion notes

- `HC_WORKER_CAPABILITIES.accessModes` is now `["read-only", "shared-checkout"]` with both
  enforcement flags still false; durable launch guards require the exact admitted exclusive
  checkout lease/owner/generation and frozen route bindings for shared writers and fail closed on
  mismatch (including mutated lease/attempt route negatives and pre-binding null semantics).
  Temporary
  Phase 2/3 closed expectations were replaced with positive and negative owner tests (including
  direct lease/owner/generation launch-guard refusals). W12 runs a real deterministic `hc` 0.1.23
  writer once in a fresh disposable Git checkout, verifies cleanup, then a reader observes the
  marker while originals remain intact; see `docs/v2-release-evidence.md` for exact results.
- Remaining gates are release authorization, a separately approved operator-only pilot preceded by
  the opt-in Claude Code disposable-checkout smoke with normal permissions, and `/impl` (deferred,
  not part of this plan).

## Review fix R3 declared-intent reader evidence (2026-12-25)

**Status:** PASS on the R3 candidate based on `7c62f73`, `39a4e0d`, `1e68953` plus uncommitted
working-tree changes (no commit/stage/stash/push/branch/tag/release/publication/rollout). Omitted and
explicit `read-only` trusted `hc` calls are now scheduled as declared-intent readers that may
overlap under both ordinary `workers.write` grants even with `enforcesReadOnly: false`; writers
remain exclusive, readers never overlap an exclusive writer or inspection hold, and old persisted
exclusive reader records stay conservative. Both enforcement flags remain false and
`isolated-worktree` remains refused. R1 unknown-launch handling and R2 alias/rootId guards remain.
Directly affected docs and the four identical README copies were updated (README SHA-256
`b25c3f7adfdfe0e98ce15f3a7e1c78dfa0e25785c833d46a426a621b1b4d40d0`). The only additional code file
required by real `hc` concurrency was `packages/core/src/v2/daemon/owner.ts`, which now uses the
`HcClient` default 5 s timeout instead of a 1 s override after the first real `hc` R3 run suspended
`launch_uncertain` when two concurrent readers each exceeded 1 s during serialized `terminal.run`.

**W06 tests (`packages/core/test/v2/checkout-queue.test.ts`, actual `hc` adapter with real
capability flags over a deterministic in-process port, barriers and independent launch/stop ledger):**
“R3 W06 overlaps actual hc declared readers, then runs queued writer before late reader under
shared-checkout grant”, “R3 W06 executes an actual hc declared reader batch, queued writer and late
reader in branch order”, “R3 W06 overlaps actual hc declared readers under the read-only grant and
denies shared writers before launch”, “R3 W06 never overlaps actual hc readers with an inspection
hold until acknowledgement”, “R3 preserves an old exclusive reader reservation conservatively
across startup”. Related updated coverage: `packages/core/test/v2/parallel.test.ts` declared-reader
overlap/exclusive-writer ordering tests; `packages/core/test/v2/writable-workers.test.ts` access
matrix assertions; `packages/core/test/v2/checkout.test.ts` legacy exclusive reader fixtures.

**Final gate results:** macOS 27.0.1 arm64 (`Darwin 27.0.0`), Node v26.12.1, npm 11.20.0, git
2.54.0, `hc 0.1.23` at `/Users/dt/.local/bin/hc`: `npm run build` PASS; `npm test` PASS 30 files /
307 tests 2.23 s; `npm run typecheck` PASS; `npm run version:check` OK (`0.1.6` lockstep);
`npm audit --audit-level=high` `found 0 vulnerabilities`; `npm run test:package` PASS;
`npm run test:e2e` PASS 23 files / 234 tests 574.66 s; `npm run test:v2:release` PASS 3 files / 6
tests 46.95 s; `HC_BIN=/Users/dt/.local/bin/hc npm run test:v2:hc` PASS 1 file / 2 tests 64.69 s.
Linux Orb `argos-v2` aarch64 (`7.2.12-orbstack-00394-gbecdd6130068`, Ubuntu 24.04.5), Node v26.12.1,
npm 11.20.0, git 2.43.0, `hc 0.1.23` at `/home/dt/.local/bin/hc`: fresh disposable tree
`/tmp/argos-v2-r3-20261225-FPojez` from tracked+non-ignored files excluding the untracked plan,
`npm ci --no-audit --no-fund` 135 packages; build PASS; `npm test` PASS 30/307 2.40 s; typecheck
PASS; version:check OK; audit 0; package PASS; full `test:e2e` PASS 23/234 195.80 s;
`test:v2:release` PASS 3/6 15.05 s; `HC_BIN=/home/dt/.local/bin/hc npm run test:v2:hc` PASS 1/2
42.82 s. Disposable Linux tree removed; VM `/home/dt/argos` mtime unchanged
`2026-12-24 08:41:57.901874318 +0700`. Detailed logs/commands and the first hc timeout failure/fix are
recorded in `docs/v2-release-evidence.md`.

**Limitations:** host Node v26.12.1 only (Node 22.19/22.24 floor matrix not re-run for R3); W06
overlap proof uses the actual hc adapter over an in-process deterministic port because real `hc`
core may serialize terminal creation internally; the 5 s per-call default bounds slow-core waits
and still suspends `launch_uncertain` if exceeded. No release, rollout, pilot, `/impl` or additional
publication is authorized; this section was added after final code/test runs.

## Review fix R3 re-review corrections (2026-12-25)

**Status:** PASS on the corrected candidate based on `890eae6` plus uncommitted working-tree changes
(no commit/stage/stash/amend/push/branch/tag/release/publication/rollout/pilot/`/impl`; untracked
`docs/01_impl_writable_workers.md` and `scripts/local-restart.sh` untouched). This re-review
corrects three defects in the R2/R3 candidate: (1) live legacy workers without a trustworthy
historical checkout snapshot are never mapped from the current project path, retain their old
path key with no inferred root identity, conflict conservatively with every scope, and keep a
home-wide writer barrier until every legacy owner verifiably drains; a rename/replacement test
renames `/repo` to `/moved`, replaces `/repo` with a fresh Git identity and asserts the barrier
survives; multiple legacy owners on distinct old paths start safely under the shared barrier.
(2) Conservative legacy leases clear exactly on verified matching stop/generation: lease matching
accepts a legacy attempt without a snapshot against a recovered lease with an assigned root id,
an absent attempt generation binds legacy generation 0 so stale callbacks cannot release a newer
generation, resume preserves the conservative legacy exclusive lease without inferring the current
root id, and verified cleanup removes only that lease/barrier entry/path count and wakes queued
successors without restart. (3) Per-path checkout accounting no longer derives `checkoutWorkers[key]`
from the count of all conflicting alias leases: exclusion still counts all conflicting leases, but
increments/decrements each canonical path key from its own count, and simultaneous readers on two
distinct paths with the same exact root identity release exact counts in both orders and across
restart with no phantoms, with a queued writer entering after both. Both `enforcesReadOnly` and
`enforcesWorktreeIsolation` remain false and `isolated-worktree` remains refused. No privileged
mounts, user state, real services or production switches were used.

**Tests replaced/added (process-free):** `packages/core/test/v2/checkout.test.ts` replaced the
obsolete current-path/mapped-owner assertions with “keeps every legacy owner on its old path key
without inferring identity from the current path”, “bars writers and holds successors for an
unchanged legacy path until verified cleanup drains it”, “never infers a legacy owner from a
renamed-and-replaced checkout path”, “starts safely with multiple legacy owners and clears the
barrier only after all verified stops”, and “fails closed on contradictory verified exclusive
owners across aliases” (independent launch counts and startup/cleanup barriers asserted).
`packages/core/test/v2/checkout-queue.test.ts` adds “R3 counts alias readers per path and releases
without phantoms in both orders”, “R3 restores exact alias reader counts across restart and
releases without phantoms”, and “matches and releases a recovered legacy lease with a root id
only on exact matching stop and generation” (stale callback/unrelated generation assertions).

**Local macOS implementer verification (host Node v26.12.1/npm 11.20.0, focused scope; parent
runs the full macOS sweep):** `npm run build` PASS; `npm run typecheck` PASS; `npm test` PASS — 30
files / 311 tests, 2.35 s; focused E2E
`npx vitest run --config vitest.e2e.config.ts packages/core/test/e2e/v2/checkout*.test.ts` PASS —
3 files / 9 tests, 58.95 s; `git diff --check` PASS. Full macOS `test:e2e`/`test:v2:release`/
`test:v2:hc` were not run in this implementer step (not claimed).

**Linux Orb `argos-v2` full recheck:** aarch64 (`7.2.12-orbstack-00394-gbecdd6130068`, Ubuntu
24.04.5), Node v26.12.1, npm 11.20.0, git 2.43.0, `hc 0.1.23` at `/home/dt/.local/bin/hc`. A fresh
disposable tree was created only from tracked + non-ignored working-tree files excluding the
untracked plan under `/tmp/argos-v2-r3rr-jUml4S` (no VM checkout modification), installed with
`npm ci --no-audit --no-fund` (135 packages), and tested with `HC_BIN=/home/dt/.local/bin/hc`.
Results: build PASS; `npm test` PASS 30 files / 311 tests 2.30 s; typecheck PASS; version:check OK
(`0.1.6` lockstep); audit `found 0 vulnerabilities`; `test:package` PASS 8.21 s; full `test:e2e`
PASS 23 files / 234 tests 203.52 s; `test:v2:release` PASS 3 files / 6 tests 15.41 s;
`test:v2:hc` PASS 1 file / 2 tests 42.89 s. The disposable tree and temporary logs were removed;
`/home/dt/argos` mtime remained `2026-12-24 08:41:57.901874318 +0700`. No VM checkout, operator
install, user state or real service was modified.

**Limitations:** legacy writers without snapshots keep the conservative home-wide barrier (no
current-path recovery claim); W12/real hc smoke uses the same isolated fixture; both enforcement
flags remain false and readers are trusted cooperating intent, not confined. No release/rollout/
pilot/publication is authorized.
