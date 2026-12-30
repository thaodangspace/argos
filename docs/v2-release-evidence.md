# Argos v2 Phase 19 release evidence

2026-12-24 · Candidate baseline commit `a63d97bdf03bbb8e464ed1226c22ad97608b5aed` plus uncommitted
Phase 19 working-tree changes (no commit, stage, push, tag, version bump or publish was performed).
Tracked+untracked non-ignored source snapshot checked by the commands below had SHA-256
`ca46989d483c54cb1312bb6f2850e4fb37ebaa7632cb682bd8e293f69d81f0ce` (this evidence document was added
after the runs; no code or test changed after the final matrix except the documentation files in
this file set). `scripts/local-restart.sh` remained unmodified. No user installation, user home,
real v1 home, default hc session/socket or real v1 database was accessed; all fixtures, temporary
homes, Node downloads and npm caches were disposable and were removed after evidence collection.

**Scope:** approved hc-only v2 distribution (Paseo/Rex Phases 15–16 deferred). **No release is
authorized by this record.**

**Historical-scope note (#50, 2026-12-30):** entries below dated 2026-12-24/25 record the former
OS-confined helper design (macOS Seatbelt/`sandbox-exec`, Linux namespaces/chroot/seccomp, AppArmor
CI setup, `platform/isolation.ts` and `probes/isolation.ts`). Under #50 that helper model is
superseded: workflow source is trusted like `hc` workers, `node:vm` is for deterministic replay,
not a security boundary, and compile/schema/replay run in supervised Node helper processes without
OS sandboxing, root or AppArmor changes. Earlier results below are preserved as historical
evidence only; references to confinement mechanisms or removed module/probe paths are not current
behavior or instructions. Current supervision, trust and compatibility are documented in
`docs/v2-security.md`, `docs/v2-policy.md`, `docs/argos-v2.md`, and the #50 section at the end of
this document.

## Commands exercised in every configuration

Exact gate sequence (run from the repository root, or from the fresh VM-local copy on Orb):

```sh
npm ci
npm run version:check
npm test
npm run typecheck
npm audit --audit-level=high
npm run test:e2e
npm run test:package
npm run test:v2:release
HC_BIN=<absolute hc 0.1.23 path> npm run test:v2:hc
```

`test:v2:release` runs the installed-tarball project (`vitest.v2-release.config.ts`): its global
setup packs the three built local tarballs and installs them into one disposable fixture with an
isolated npm cache, then runs `installed.test.ts`, `cold-start.test.ts` and `coexistence.test.ts`.
`test:v2:hc` is the opt-in real-adapter suite and was passed an explicit `HC_BIN`:
`/Users/dt/.local/bin/hc` on macOS and `/home/dt/.local/bin/hc` on Linux Orb `argos-v2`; both report
`hc 0.1.23`.

## Platform matrix and observed results

All six combinations passed every gate. `npm ci` completed with 0 vulnerabilities, `npm audit
--audit-level=high` reported `found 0 vulnerabilities`, `npm run version:check` printed
`version:check: @thaodangspace/argos-sdk@0.1.6 + @thaodangspace/argos-core@0.1.6 +
@thaodangspace/argos@0.1.6 ok`, `npm run typecheck` had no diagnostics, and `npm run test:package`
printed `package-smoke: @thaodangspace/argos-sdk, @thaodangspace/argos-core and @thaodangspace/argos
pack, install, typecheck and run from local tarballs`.

| Platform / OS | Node | npm | `npm test` | `npm run test:e2e` | `npm run test:v2:release` | `HC_BIN=... npm run test:v2:hc` |
|---|---|---|---|---|---|---|
| macOS 27.0.1 arm64 (`Darwin 27.0.0`, host checkout) | v26.12.1 | 11.20.0 | 24 files / 224 tests, 3.24 s | 19 files / 214 tests, 590.66 s | 3 files / 6 tests, 47.14 s | 1 file / 1 test, 46.20 s |
| macOS 27.0.1 arm64 (disposable Node 22.19.0) | v22.19.0 | 10.9.3 | 24 / 224, 2.18 s | 19 / 214, 234.37 s | 3 / 6, 22.53 s | 1 / 1, 31.95 s |
| macOS 27.0.1 arm64 (disposable Node 22.24.0) | v22.24.0 | 10.9.9 | 24 / 224, 1.93 s | 19 / 214, 213.40 s | 3 / 6, 18.20 s | 1 / 1, 30.29 s |
| Linux Orb `argos-v2` aarch64 (`7.2.12-orbstack`, VM-local copy) | v26.12.1 | 11.20.0 | 24 / 224, 4.23 s | 19 / 214, 218.39 s | 3 / 6, 18.50 s | 1 / 1, 35.22 s |
| Linux Orb `argos-v2` (disposable Node 22.19.0) | v22.19.0 | 10.9.3 | 24 / 224, 6.61 s | 19 / 214, 228.88 s | 3 / 6, 20.13 s | 1 / 1, 30.72 s |
| Linux Orb `argos-v2` (disposable Node 22.24.0) | v22.24.0 | 10.9.9 | 24 / 224, 6.01 s | 19 / 214, 226.66 s | 3 / 6, 24.92 s | 1 / 1, 30.21 s |

- **Supported Node floor (`22.19.0`) and CI line (`22` → `22.24.0`)** were verified in disposable
  environments on both platforms, not via global installs: checksum-verified official
  `nodejs.org` `darwin-arm64`/`linux-arm64` tarballs extracted under fresh temp directories with
  isolated `HOME`, `TMPDIR`, npm cache/userconfig and fresh source snapshots.
- **Linux Orb isolation:** `git ls-files -z --cached --others --exclude-standard` was archived and
  transferred into a **new VM-local `mktemp -d "$HOME/argos-p19-…"`** before install/build on every
  run (`/home/dt/argos-p19-26-Hod0KD`, `/home/dt/argos-p19-22190-OgDSPX`,
  `/home/dt/argos-p19-22190-dhfb1T`). `/home/dt/argos` was never overwritten; its observed mtime
  stayed `2026-12-24 08:41:57 +0700` before and after. Temporary copies were removed afterwards.
- **Deviation fixed during verification (historical; superseded by #50, see 2026-12-30 section):** the first Node 22.19.0/22.24.0 runs on macOS failed
  helper startup (`helper_exited`, code 1) because official Node 22 binaries read
  `/System/Library/OpenSSL/openssl.cnf` during startup and the Seatbelt default-deny profile did
  not allow that system file. `packages/core/src/v2/platform/isolation.ts` (and the Phase 1 probe
  copy `packages/core/test/e2e/v2/probes/isolation.ts`) now grants that one read-only literal when
  present, without widening `/System` access. After this fix the full six-configuration matrix above
  passed; Node 26.12.1 behavior was re-verified too. No other code changed after the final matrix.
- **Raw command logs** (redacted summaries only, no source/prompt/result credentials) were kept
  locally at `/tmp/argos-p19-macos.log`, `/tmp/argos-p19-mac-22190.log`,
  `/tmp/argos-p19-mac-22240.log`, `/tmp/argos-p19-orb.log`, `/tmp/argos-p19-orb-22190.log` and
  `/tmp/argos-p19-orb-22240.log`; this document is the committed/text evidence summary.

## Phase 19 installed-tarball release suite observations

All observations below are assertions or measured behavior of `npm run test:v2:release` (3 files,
6 tests) passing on every row of the matrix; automatic tests use deterministic worker-free
workflows and no real hc service.

- **`installed.test.ts`:** packs/installs all three candidate tarballs; verifies exact installed
  package versions, assets, dependency allowlist/no forbidden v1/UI packages, executable shebang
  bin, installed SDK typecheck of `review.ts` and installed SDK runtime import. Runs the installed
  `argos` bin on default `$HOME/.argos/v2`, custom `ARGOS_V2_HOME` and explicit `--home`: passive
  `daemon status` reports not running without creating `daemon.json`/`argos.sqlite`, the author
  exits after admission, a fresh client `wait` returns the terminal result, and `daemon stop` ends
  the owner/socket. Files are `0600` inside the `0700` home; `daemon.token` is absent from
  `daemon.json`.
- **`cold-start.test.ts`:** 20 simultaneous cold installed CLI clients per round. Round 1 (10
  distinct request IDs, each duplicated twice) admitted exactly 10 runs with one run ID per distinct
  request and one live owner (`daemon.json` pid equals `daemon status` pid and the sole `__serve`
  process for that home). Same request ID with changed payload returned `request_conflict` (exit 2)
  and no new run; a new client retrieved `{goal:"goal-0"}`. After graceful stop, round 2 repeated
  20 cold clients for 5 new request IDs (4 duplicates each), admitted exactly 5 additional runs
  (15 total), returned the original run ID when replaying the old `race-0` request after cold
  restart, kept one owner, and stopped cleanly.
- **`coexistence.test.ts`:** disposable synthetic v1 home contains `token`, `serve.pid`, a real
  SQLite `argos.sqlite` with pending run and due schedule documents, `-wal`/`-shm` sentinel files,
  a worktree marker and pending-run/schedule sentinel files. Before/after snapshots (paths, modes,
  contents/SHA-256) are identical outside the dedicated v2 subtree. Default v2 is the conventional
  `.argos/v2` child; custom v2 home leaves the v1 sentinel and `$HOME/.argos` untouched; refused
  aliases (exact v1 home, non-dedicated v1 descendant, deeper descendant under v1/v2, ancestor of
  v1, default v1 home, existing home containing a v1 token marker, symlinked home, non-private
  0755 home) failed with `home_invalid`/`home_permissions` (exit 3), created no storage and spawned
  no owner. Retired v1 commands (`serve`, `schedule`, `doctor`, `chart`, `hc`, `rex`, `worktree`,
  `db`, `fork`, `retry`, `rm`) returned exit 2 `unknown v2 command` with no state change. While the
  v2 owner ran, its only listener was the private Unix socket inside the v2 home; TCP listener query
  (`lsof` on macOS, `/proc/<pid>/fd` + `/proc/net/tcp*` on Linux) returned empty and no process
  referenced the fake v1 home. The past-due sentinel schedule never fired.

## §9 release evidence matrix

Each row was executed within the full `npm test` (224 tests), `npm run test:e2e` (214 tests) and
`npm run test:v2:release` (6 tests) runs on all six matrix configurations above; all passed.

| §9 | Scenario | Primary evidence (all passed) |
|---|---|---|
| 1 | 20 simultaneous cold clients | `packages/core/test/e2e/v2/cold-start.test.ts` (installed CLI, two rounds × 20 clients, one owner, 10+5 runs, duplicate IDs, `request_conflict`, cold-restart receipt replay), `packages/core/test/e2e/v2/vertical.test.ts` (20 real CLI clients), `packages/core/test/v2/history.test.ts`/`lifecycle.test.ts` |
| 2 | Author exits immediately | `packages/core/test/e2e/v2/installed.test.ts` (default/custom/`--home` + new client `wait`), `packages/core/test/e2e/v2/journey.test.ts`, `vertical.test.ts`, `hc.real.ts` (real hc smoke, daemon death/new client) |
| 3 | Kill after intent, launch before reply, settlement | `packages/core/test/e2e/v2/recovery.test.ts` (hc kill matrix with independent ledger, 0/1/2 launches and adoption/no relaunch), `vertical.test.ts` (three crash windows), `hc.real.ts` (repeat across daemon death), `packages/core/test/v2/worker.test.ts`/`hc.test.ts` |
| 4 | Reverse-order parallel completion across restart | `packages/core/test/v2/parallel.test.ts` and `packages/core/test/e2e/v2/parallel.test.ts` (reverse completions, stable branch paths/input order, bounded counters, restart at capacity, no duplicate work), `journey.test.ts` review fan-out |
| 5 | Edit waiting source and change SDK | `packages/core/test/e2e/v2/recovery.test.ts` (edited source never replaces frozen artifact; missing/incompatible runtime/SDK/revoked role refuse resume; restore resumes original history), `history.test.ts`, `lifecycle.test.ts`, `privacy.test.ts` |
| 6 | Gate race, overdue timer, cancellation during fan-out | `packages/core/test/v2/waits.test.ts`, `packages/core/test/e2e/v2/waits.test.ts`, `journey.test.ts`, `parallel.test.ts` (one winning decision, original wake instant, cancellation fence/no post-fence launch, unresolved cleanup), `hc.real.ts` review gate accept/reject/zero areas |
| 7 | Forbidden import, runaway loop, oversized result, forged command | `packages/core/test/v2/privacy.test.ts`, `packages/core/test/e2e/v2/security.test.ts`, `isolation-probe.test.ts`, `limits-probe.test.ts` (bounded rejection/termination, no prohibited effect, sentinel privacy, healthy control run/daemon, exact limit boundaries, sampled 256 MiB monitor) |
| 8 | Install beside v1 | `packages/core/test/e2e/v2/installed.test.ts` and `coexistence.test.ts` (installed CLI/SDK without UI or manual server startup; disposable fake v1 sentinel snapshot/modes unchanged; dedicated v2 subtree only; refused aliases; no v1 command/timer/TCP listener), `npm run test:package`, `packages/cli/test/publish.test.ts` |

### Real hc smoke (`npm run test:v2:hc`) details

Each matrix row ran the single opt-in real hc suite against a fresh private
`/tmp/argos-v2-hc-real-*` root with isolated `HOME`/`XDG_*`/`HC_SESSION`/socket; the test verifies
the endpoint is under the temp root and did not pre-exist before touching any terminal. It uses the
copied deterministic local fixture template `hc-worker.mjs` and no model, external agent, network,
user template or host hc daemon; owned daemons, isolated core/socket and temp root are cleaned. The
suite passed on macOS and Linux Orb for every Node tested (1 file / 1 test each; 30–46 s).

## Offline release resolution and CI guards

- `packages/cli/test/release-resolve.test.ts` (8 tests, part of `npm test`) verifies present, absent,
  partial publication, repair, dry-run, three packages and fail-closed auth/transport/malformed/
  unexpected registry replies; only explicit npm E404/ETARGET not-found counts as absent. Delayed
  registry reads are tested both through `waitForPublishedVersion` (bounded retries/sleeps/transient
  error) and by executing `scripts/release-resolve.mjs --verify-published` against a stub `npm`
  (all three packages readable on attempt 3 after two delayed failures; unreadable fails closed
  after the configured attempts with exit 1). `scripts/release-resolve.mjs` uses `--prefer-online`
  and defaults to 40 × 15 s per package.
- `packages/cli/test/publish.test.ts` (35 tests, part of `npm run test:e2e`) verifies lockstep
  manifests/pins/Node floor, exact tarball allowlists and assets, no v1/UI packages, publish order
  SDK → core → CLI, version/provenance/human-approval (`npm-publish` environment) guards,
  `--require-v2-release` before build/publish, partial/repair/dry-run handling, and the CI configuration:
  `.github/workflows/test.yml` now uses one `ubuntu-latest` job on Node `22.19.0` and runs all gates including `test:package`, `test:e2e` and
  `test:v2:release`; `release.yml` runs the installed release checks and offline resolver before
  any publish path. No test performs a real publication, tag or bump.

## Limitations, red/blocked gates and honest caveats

- **All requested local gates passed** on all six platform/Node configurations; no gate is red or
  blocked. Missing evidence was not substituted by a skip.
- **CI workflow execution scope:** the GitHub Actions workflow matrix itself was validated offline
  (`publish.test.ts` structure assertions and resolver stub tests) and its matrix was executed as
  the local equivalent above; no remote GitHub-hosted Actions run was triggered from this
  environment. That is a limitation of this evidence collection, not a substitute for CI once
  enabled.
- **No release authorization:** candidate version remains `0.1.6`; `--require-v2-release` refuses
  release/publish until an explicitly authorized stable `>= 2.0.0` version. No publish, bump, tag,
  stage, commit or push occurred. Paseo/Rex remain deferred; `hc` is the only backend.
- **Fixture scope:** automatic tests use worker-free workflows or deterministic in-process hc
  fakes; no external models, paid calls or network services are used. Real hc evidence uses only the
  isolated local fixture and deterministic template; host hc state/config was not touched.
- **Inherited security limits (historical; superseded by #50, see 2026-12-30 section):** sampled 256 MiB workload-tree RSS is a
  monitor, not a hard cap; macOS Seatbelt is deprecated and Linux confinement is namespaces +
  chroot + seccomp process-creation filtering rather than a full syscall allow-list; hc workers have
  operator authority and read-only/worktree isolation is trusted-worker intent; there is no
  exactly-once remote execution claim; retention has no automatic deletion and ordinary deletion
  is not secure erasure; `0600` files are not encryption at rest. A host missing confinement tools,
  native compiler/headers or accounting fails closed.
- **Audit snapshot:** `npm audit --audit-level=high` reported 0 vulnerabilities on the run date
  (2026-12-24); registry advisory state can change later.

## Phase 7 writable-workers candidate evidence (2026-12-25)

**Scope:** implement Phase 7 only of `docs/01_impl_writable_workers.md` on the Phase 1–6 commits
(`8cbb685`, `2c7690b`, `750e1ea`, `903abf0`, `eadd829`, `8854ad0`) plus uncommitted working-tree
changes. No commit, stage, stash, amend, push, branch, tag, release, publication, rollout, pilot,
`/impl` use or real operator session occurred; the untracked plan file
`docs/01_impl_writable_workers.md` was not touched. `scripts/local-restart.sh` and `.github`
release workflows were not modified. No SDK changes or Herdr Core changes were made.

**Candidate behavior enabled (trusted template/cwd/permissions/protocol unchanged):**
`packages/core/src/v2/adapters/hc.ts` advertises `accessModes: ["read-only", "shared-checkout"]`
with `enforcesReadOnly: false` and `enforcesWorktreeIsolation: false`; `isolated-worktree` is still
refused before launch as `write_mode_unsupported`, policy denial remains `policy_denied` with
frozen/current source, and no Claude permission switches were added. Matching durable dispatch
guards in `packages/core/src/v2/durable/worker.ts` / `parallel.ts` require the exact admitted
exclusive checkout owner, lease identity and generation before the shared-checkout launch crossing
(including checkout key, run, operation, branch, ordinal, attempt, launch id, generation, mode,
exclusive flag, name, labels, owner map, exclusive holder and single-worker occupancy); mismatched
or missing ownership fails closed. Both enforcement flags stay false in capabilities, status and
watch. W01–W11 evidence above remains; temporary Phase 2/3 “hc keeps shared writers closed”
expectations were replaced by positive admitted-writer and negative policy/capability/owner tests,
plus direct lease/owner/generation launch-guard negative tests in
`packages/core/test/v2/checkout-queue.test.ts`.

**W12 real `hc` 0.1.23 evidence:** `packages/core/test/e2e/v2/hc.real.ts` now has a second test on
a separate fresh `/tmp/argos-v2-hc-real-*` root with unique `HC_SESSION`, isolated
`HOME`/`XDG_*`/socket verified under that root and not pre-existing, a disposable Git checkout with
two committed original files, and the deterministic local template/fixture
`fixtures/hc-worker.mjs`. It runs a writer with explicit `write: 'shared-checkout'`, then waits for
the durable `{out:{written:true}}` result and verified cleanup (attempt `workerWriteMode:
"shared-checkout"`, `cleanup: "done"`, `stopVerified: true`, `checkoutHeld: false`, generation > 0,
empty checkout requests, zero unresolved workers, status checkout flags false, isolated `hc`
`live: 0, finished: 0`), then runs a reader with `write: 'read-only'` and receives
`{out:{marker:"written-once\n"}}`. Assertions: separate ledger has exactly one writer launch line,
marker created once with exclusive `wx`, reader sees it only after verified cleanup, both original
tracked files are byte-identical, and `git diff --exit-code` is clean. Only owned temp root,
daemons, isolated core/socket and fixture processes were cleaned; the host/default `hc` service,
user templates, repository checkout and VM checkout were untouched. The fixture adds only the W12
writer/reader prompt forms and emits the existing framed result protocol.

| Platform / OS | Node / npm | `npm run build` | `npm test` | `npm run typecheck` | `npm run version:check` | `npm audit --audit-level=high` | `npm run test:e2e` | `HC_BIN=... npm run test:v2:hc` | `npm run test:package` | `npm run test:v2:release` |
|---|---|---|---|---|---|---|---|---|---|---|
| macOS 27.0.1 arm64 (`Darwin 27.0.0`), `hc 0.1.23` at `/Users/dt/.local/bin/hc` | v26.12.1 / 11.20.0 | PASS | PASS — 30 files / 293 tests, 1.79 s | PASS | OK (`0.1.6` lockstep) | `found 0 vulnerabilities` | PASS — 23 files / 233 tests, 565.33 s | PASS — 1 file / 2 tests, 63.46 s | PASS (`package-smoke` all three tarballs) | PASS — 3 files / 6 tests, 45.26 s |
| Linux Orb `argos-v2` aarch64 (`7.2.12-orbstack-00394-gbecdd6130068`, Ubuntu noble), `hc 0.1.23` at `/home/dt/.local/bin/hc`, git 2.43.0 | v26.12.1 / 11.20.0 | PASS | PASS — 30 files / 293 tests, 1.53 s | PASS | OK (`0.1.6` lockstep) | `found 0 vulnerabilities` | PASS — 23 files / 233 tests, 199.55 s | PASS — 1 file / 2 tests, 42.70 s | PASS (`package-smoke` all three tarballs) | PASS — 3 files / 6 tests, 14.25 s |

`git diff --check` PASS on macOS; README equality verified by identical SHA-256
`586c70dfa52b67afb01ea2a912557c8c674e8185bc9fa6d467642a31639fd97b` across `README.md`, `packages/cli/README.md`,
`packages/core/README.md` and `packages/sdk/README.md` (see note below).

**Independent macOS verification:** `npm run test:v2:release` failed once (5/6, 36.89 s). The captured output retained only the summary, so the cause is unknown. Two unchanged reruns passed (6/6, 43.39 s and 44.31 s). Treat this as an unresolved intermittent failure before rollout. The other candidate gates passed independently, including both real hc tests.

**Linux Orb reproduction details:** the documented Orb VM `argos-v2` was available. A fresh
disposable `/tmp/argos-v2-phase7-final-20261225` directory was created only for this run; the
candidate working tree was streamed there as a tar excluding `node_modules`, `.git`, `dist`,
`coverage` and the untracked plan file, then `npm ci --no-audit --no-fund` installed 135 packages in
that directory. All commands in the table ran inside that exact candidate copy with `HC_BIN=
/home/dt/.local/bin/hc`; the VM's `~/argos` checkout and `/home/dt/.local/bin/hc` installation were
never modified. The disposable directory and temporary logs were removed afterwards. This is Linux
host-Node evidence only (v26.12.1); the Phase 19 six-combination Node floor matrix above is
historical and was not re-run for this Phase 7 candidate.

This Phase 7 section (a documentation file) was updated after the final Linux/macOS re-runs
following the phase-review fix; no code or test changed after those runs. The table and SHA-256
line above record the final re-verified candidate.

**Review fix and deviations / notes for review:**
- Phase-review fix: `heldCheckoutOwnerMatches` now compares `lease.route` with
  `attempt.routingDigest` and with the verified current adapter route supplied by the worker launch
  crossing; non-null route assertions must agree across attempt, lease and adapter, while a
  pre-binding `null` asserts nothing and is bound on both attempt and lease during the crossing.
  Mismatched non-null routes fail closed `invalid_run_state` before external writer dispatch.
  Negative tests in `packages/core/test/v2/checkout-queue.test.ts` mutate only the lease route (and
  separately only the attempt route) and assert refusal; pre-binding null combinations are also
  covered. Semantics are documented in the code comment and `docs/architecture.md` /
  `docs/v2-security.md`. Earlier evidence lines above record the pre-review run; the final table
  reflects the re-run after this fix.
- The README SHA-256 line above was corrected from the previously recorded MD5 digest
  (`dff0276f7bfed2ac4c8efc33d6c33736`) to the actual SHA-256
  `586c70dfa52b67afb01ea2a912557c8c674e8185bc9fa6d467642a31639fd97b`; all four README copies
  verify equal with `shasum -a 256`.
- Two pre-existing timing-sensitive E2E test helpers were corrected after the first full runs:
  the initial Linux `test:e2e` failed one `writable-workers` wait because
  `packages/core/test/e2e/v2/writable-workers.test.ts` `flushUntil` looped a fixed 12,000
  `setImmediate` iterations (too short on the Linux host); it now polls with a 10 s deadline and
  1 ms yield without changing assertions. Repeated full macOS `test:e2e` runs failed one `waits`
  assertion because `packages/core/test/e2e/v2/waits.test.ts` asserted `status: "waiting"`
  immediately after a gate-list poll while root settlement could still commit; it now waits up to
  the existing 30 s deadline for the same `waiting` status before asserting. Both fixes affect
  only test waiting helpers, preserve asserted outcomes and are reported as test corrections, not
  product weakening.
- Root and package READMEs were not byte-identical at baseline despite `AGENTS.md` stating they are
  copies; all four were updated to the same content and verified equal per the Phase 7 task.
- W12 covers a single writer then a reader between two separate runs after verified writer cleanup,
  not an implementation-to-review phase lease; ownership still spans one attempt including cleanup
  and another run may intervene between calls. No rollback/reset/clean/stash/commit is performed by
  Argos; the operator-only pilot, Claude Code disposable-checkout smoke and `/impl` remain outside
  this evidence and unauthorized.

## Review fix R3 declared-intent reader evidence (2026-12-25)

**Scope and baseline:** R3 implements declared-intent reader scheduling for trusted `hc` after
commits `7c62f73` (Phase 7 candidate), `39a4e0d` (R1 unknown-launch reconciliation) and `1e68953`
(R2 alias/rootId checkout conflicts) plus uncommitted working-tree changes. No commit, stage,
stash, amend, push, branch, tag, release, publication, rollout, pilot or `/impl` use occurred. The
untracked plan `docs/01_impl_writable_workers.md` and `scripts/local-restart.sh` were not touched.
`packages/core/src/v2/adapters/access.ts`, `durable/{worker,attempts,parallel}.ts` now treat omitted
and explicit `read-only` intent as non-exclusive declared readers under both ordinary `workers.write`
grants regardless of the honest `enforcesReadOnly: false` capability; writers remain exclusive and
never overlap readers, active writers or inspection holds. Existing persisted exclusive reader
reservations remain exclusive conservatively in queue/attempt/admission/startup/retry paths. Both
enforcement flags remain false and `isolated-worktree` remains refused before launch. The only
non-scope-file code change directly required by real `hc` concurrency was
`packages/core/src/v2/daemon/owner.ts`: the default `HcClient` timeout (5 s from `client.ts`) is
now used instead of a 1 s override, because `hc 0.1.23` may serialize concurrent `terminal.run`
past 1 s; with 1 s both readers timed out and suspended `launch_uncertain`, while the default lets
both complete. Directly affected docs were updated (`docs/{argos-v2,architecture,v2-policy,v2-security}.md`)
and all four identical README copies retain equal SHA-256
`b25c3f7adfdfe0e98ce15f3a7e1c78dfa0e25785c833d46a426a621b1b4d40d0`.

**W06 tests added/updated (process-free, actual `hc` adapter over in-process port with real
capability flags, barriers and independent launch/stop ledger):**
`packages/core/test/v2/checkout-queue.test.ts`:
“R3 W06 overlaps actual hc declared readers, then runs queued writer before late reader under
shared-checkout grant”, “R3 W06 executes an actual hc declared reader batch, queued writer and late
reader in branch order”, “R3 W06 overlaps actual hc declared readers under the read-only grant and
denies shared writers before launch”, “R3 W06 never overlaps actual hc readers with an inspection
hold until acknowledgement”, and “R3 preserves an old exclusive reader reservation conservatively
across startup”. `packages/core/test/v2/parallel.test.ts` replaced obsolete serialization
expectations with declared-reader overlap/exclusive-writer ordering tests (“schedules declared
readers concurrently, holds writers exclusive and refuses isolation”, “overlaps declared trusted hc
read-only branches at bounded concurrency without claiming enforcement”, “allows declared trusted hc
readers across simultaneous runs without claiming enforcement”, “orders mixed
declared-reader/declared-writer siblings in both orders and never overtakes a blocked index”,
“retains exclusive writer checkout protection across restart until the original worker is
released”). `packages/core/test/v2/writable-workers.test.ts` adds declared-reader access matrix
assertions; `packages/core/test/v2/checkout.test.ts` legacy tamper fixtures explicitly mark
pre-R3 exclusive reader attempts `exclusiveCheckout: true`.

**Final gate matrix on the completed R3 candidate:**

| Platform / OS | Node / npm / hc / git | `npm run build` | `npm test` | `npm run typecheck` | `npm run version:check` | `npm audit --audit-level=high` | `npm run test:package` | `npm run test:e2e` | `npm run test:v2:release` | `HC_BIN=... npm run test:v2:hc` |
|---|---|---|---|---|---|---|---|---|---|---|
| macOS 27.0.1 arm64 (`Darwin 27.0.0`), `hc 0.1.23` at `/Users/dt/.local/bin/hc` | v26.12.1 / 11.20.0 / 0.1.23 / 2.54.0 | PASS | PASS — 30 files / 307 tests, 2.23 s | PASS | OK (`0.1.6` lockstep) | `found 0 vulnerabilities` | PASS (`package-smoke` all three tarballs) | PASS — 23 files / 234 tests, 574.66 s | PASS — 3 files / 6 tests, 46.95 s | PASS — 1 file / 2 tests, 64.69 s |
| Linux Orb `argos-v2` aarch64 (`7.2.12-orbstack-00394-gbecdd6130068`, Ubuntu 24.04.5), `hc 0.1.23` at `/home/dt/.local/bin/hc` | v26.12.1 / 11.20.0 / 0.1.23 / 2.43.0 | PASS | PASS — 30 files / 307 tests, 2.40 s | PASS | OK (`0.1.6` lockstep) | `found 0 vulnerabilities` | PASS (`package-smoke` all three tarballs) | PASS — 23 files / 234 tests, 195.80 s | PASS — 3 files / 6 tests, 15.05 s | PASS — 1 file / 2 tests, 42.82 s |

Exact follow-up commands run on macOS (repository root): `npm run typecheck`; `npm test`;
`npm run build`; focused E2E
`npx vitest run --config vitest.e2e.config.ts packages/core/test/e2e/v2/writable-workers.test.ts packages/core/test/e2e/v2/parallel.test.ts packages/core/test/e2e/v2/checkout.test.ts packages/core/test/e2e/v2/checkout-recovery.test.ts packages/core/test/e2e/v2/checkout-acknowledge.test.ts`
(PASS — 5 files / 27 tests, 107.20 s); `npm run version:check`;
`npm audit --audit-level=high`; `npm run test:package`; `npm run test:e2e`;
`npm run test:v2:release`; `HC_BIN=/Users/dt/.local/bin/hc npm run test:v2:hc`; `git diff --check`.
On Linux Orb `argos-v2`, a fresh disposable tree was created only from
`git ls-files -z --cached --others --exclude-standard` (excluding the untracked plan) under
`/tmp/argos-v2-r3-20261225-FPojez`, installed with `npm ci --no-audit --no-fund` (135 packages),
then the same gates were run with `HC_BIN=/home/dt/.local/bin/hc`; the disposable tree was removed
afterwards and `/home/dt/argos` mtime remained `2026-12-24 08:41:57.901874318 +0700`. No VM checkout,
operator install or user state was modified.

**Failure captured and resolved during R3 verification:** the first macOS
`HC_BIN=/Users/dt/.local/bin/hc npm run test:v2:hc` run failed one of two tests (49.10 s): the
parallel two-reviewer `review.ts` workflow suspended `launch_uncertain: hc protocol check did not
prove a safe adoption scan`. Diagnostics showed both reviewer launches timed out at 1 s because the
daemon client had `timeoutMs: 1_000` while `hc 0.1.23` serialized concurrent `terminal.run` work
past 1 s, and the immediate adoption `hello` also timed out. Changing
`packages/core/src/v2/daemon/owner.ts` to the `HcClient` default 5 s per-call timeout fixed it;
the final macOS and Linux `test:v2:hc` runs both passed 2 tests. `npm run test:v2:release` passed on
both the pre-fix and final macOS candidates (45.09 s and 46.95 s) and Linux (15.05 s); no
intermittent release failure was observed on this R3 candidate (the earlier Phase 7 intermittent
release note above remains historical and unresolved).

**Limitations:** only host Node `v26.12.1` / npm `11.20.0` was exercised for R3 on both platforms;
the historical Node `22.19.0`/`22.24.0` floor matrix above was not re-run. W06 scheduling overlap is
proven with the actual `hc` adapter over a deterministic in-process port with real capability
flags, barriers and an independent launch/stop ledger; real `hc` core may serialize terminal
creation internally, so the real `hc` smoke validates completion and cleanup rather than measuring
simultaneous OS worker processes. `enforcesReadOnly` and `enforcesWorktreeIsolation` remain false;
readers are trusted cooperating intent, not confined, and no release/rollout/publication is
authorized. This R3 section is a documentation update after the final runs; no code or test changed
after the matrix above.

## Review fix R3 re-review corrections (2026-12-25)

**Scope and baseline:** corrected candidate after `890eae6` (R3 declared-intent reader scheduling)
plus uncommitted working-tree changes. No commit, stage, stash, amend, push, branch, tag, release,
publication, rollout, pilot or `/impl` use occurred; untracked `docs/01_impl_writable_workers.md`
and `scripts/local-restart.sh` were untouched. This corrects the R2/R3 candidate: live legacy
workers without a trustworthy historical checkout snapshot are never mapped from the current
project path (renaming `/repo` to `/moved` and replacing `/repo` with a fresh Git checkout keeps
the home-wide writer barrier until every legacy owner verifiably drains; multiple legacy owners
start safely under the shared barrier); conservative legacy leases clear only on exact matching
verified stop/generation without inferring the fresh path root identity, preserve unrelated
generations/barrier entries and wake successors without restart; and per-path `checkoutWorkers`
counts use the per-path count while exclusion still counts all conflicting alias leases, so two
simultaneous readers on distinct paths with the same exact root identity release exact counts in
both orders and across restart with no phantoms before a queued writer enters. Both enforcement
flags remain false and `isolated-worktree` remains refused. Prior R3 test names and results above
remain historical; the corrected tests are listed in `docs/v2-writable-workers-evidence.md`.

**Corrected candidate gate results:**

- macOS implementer focused verification (host Node v26.12.1, npm 11.20.0, git 2.54.0, `hc 0.1.23`
at `/Users/dt/.local/bin/hc`): `npm run build` PASS; `npm run typecheck` PASS; `npm test` PASS —
  30 files / 311 tests, 2.35 s; focused E2E
  `npx vitest run --config vitest.e2e.config.ts packages/core/test/e2e/v2/checkout*.test.ts` PASS —
  3 files / 9 tests, 58.95 s; `git diff --check` PASS. Independent macOS arm64 verification on the same candidate passed:
  `npm run version:check`, `npm run build`, `npm test` (311 tests), `npm run typecheck`,
  `npm audit --audit-level=high` (0 vulnerabilities), `npm run test:package`, `npm run test:e2e`
  (234 tests, 591.96 s), `npm run test:v2:release` (6 tests, 54.26 s) and
  `HC_BIN=/Users/dt/.local/bin/hc npm run test:v2:hc` (2 tests, 63.73 s).
- Linux Orb `argos-v2` aarch64 (`7.2.12-orbstack-00394-gbecdd6130068`, Ubuntu 24.04.5), Node
  v26.12.1 / npm 11.20.0 / git 2.43.0 / `hc 0.1.23` at `/home/dt/.local/bin/hc`, fresh disposable
  tree `/tmp/argos-v2-r3rr-jUml4S` from tracked + non-ignored working-tree files excluding the
  untracked plan (no VM checkout changes), `npm ci --no-audit --no-fund` (135 packages):
  `npm run build` PASS; `npm test` PASS 30 files / 311 tests 2.30 s; `npm run typecheck` PASS;
  `npm run version:check` OK (`0.1.6` lockstep); `npm audit --audit-level=high`
  `found 0 vulnerabilities`; `npm run test:package` PASS 8.21 s; full `npm run test:e2e` PASS
  23 files / 234 tests 203.52 s; `npm run test:v2:release` PASS 3 files / 6 tests 15.41 s;
  `HC_BIN=/home/dt/.local/bin/hc npm run test:v2:hc` PASS 1 file / 2 tests 42.89 s. Disposable
  tree/temporary logs removed; `/home/dt/argos` mtime unchanged
  `2026-12-24 08:41:57.901874318 +0700`. No VM checkout, operator install or user state modified.

**Limitations:** same as the R3 section: host Node v26.12.1 only on both platforms for this
recheck; declared-reader overlap is proven with the actual `hc` adapter over an in-process
deterministic port because real `hc` core may serialize terminal creation; legacy owners keep a
conservative barrier because their historical checkout cannot be proven from the current path;
both enforcement flags remain false and readers are trusted cooperating intent, not confined. No
release, rollout, pilot, `/impl` or publication is authorized.

## #50 trusted workflow source evidence (2026-12-30)

**Scope and trust change.** #50 removes the OS confinement requirement only: workflow source is
trusted like `hc` workers and can exercise the operator's authority; `node:vm` is for deterministic
replay, not a security boundary. Never run untrusted workflows. Compile, schema extraction and
replay run in separate supervised Node helper processes without OS sandboxing, Seatbelt/namespace/
chroot/mount/seccomp mechanisms, root or AppArmor/sysctl changes. Minimal environment (no RPC
token), private work directory, bounded frames, CPU/wall/heap and sampled workload-tree RSS limits,
termination and fail-closed monitoring, import checks, `Math.random` rejection and VM restrictions
including `Date`/`Intl`/`performance` are retained; frozen artifacts, history, versions, budgets,
resume and worker policy are unchanged. There is no optional sandbox mode or silent fallback.

**Actual Phase 3 evidence (parent run).** Host: macOS 27.0.1 (build 26A434; Darwin 27.0.0 arm64),
Node v26.12.1, npm 11.20.0, Apple clang 21.0.0; source through commit `5030cc3`. Exact command:
`npm run build && npx vitest run --config vitest.e2e.config.ts packages/core/test/e2e/v2/{*probe,security,history,validator}.test.ts`
→ **8 files / 80 tests passed**. The expanded suite was `limits-probe.test.ts`,
`replay-probe.test.ts`, `startup-probe.test.ts`, `supervised-probe.test.ts`,
`transaction-probe.test.ts`, `security.test.ts`, `history.test.ts` and `validator.test.ts`. It
covered supervised evaluation and resource limits, fail-closed monitoring, deterministic replay,
sentinel privacy/hostile refusals, workflow validation and pre-change frozen artifact/history
compatibility and resume from a sanitized fixture on the current Node runtime label (not raw
SQLite).

**Open evidence / limitations.** Stock Ubuntu 24.04 unprivileged validation and run are **not
verified** in this evidence (no stock Ubuntu run was recorded; only the historical Orb VM evidence
above exists for older commits). No real `hc` worker test, full test/release sweep, publication or
release authorization is claimed here. Missing platform evidence remains open, not passed.
