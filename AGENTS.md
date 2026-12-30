# AGENTS.md — Argos v2

Argos v2 is a durable TypeScript workflow engine for **herdr-core (`hc`)** workers. An author writes
one TypeScript module importing only `@thaodangspace/argos-sdk`; the `argos` CLI submits it to one
private local auto-daemon per v2 home; the daemon owns pi-durable SQLite, supervised compilation and
deterministic replay, and dispatches worker calls to `hc` terminals. The 2026-12-24 scope change
makes `hc` the **only** v2 backend: Paseo and Rex ports (plan Phases 15–16) are **deferred, not
completed**. There is no YAML engine, web UI, browser bundle, schedule daemon, TUI, cron or v1
compatibility layer in the v2 packages. v1 state is never read, migrated, repaired, chmodded or
deleted by v2. No v2 release is authorized by this checkout.

This file replaces the obsolete v1 AGENTS notes. Authoritative contracts:
[`docs/argos-v2.md`](docs/argos-v2.md), [`docs/v2-security.md`](docs/v2-security.md),
[`docs/v2-policy.md`](docs/v2-policy.md), [`docs/v2-cli.md`](docs/v2-cli.md),
[`docs/v2-clean-start.md`](docs/v2-clean-start.md), [`docs/v2-hc-smoke.md`](docs/v2-hc-smoke.md),
[`docs/architecture.md`](docs/architecture.md), [`docs/v2-release-evidence.md`](docs/v2-release-evidence.md).

## Approved scope and platform invariants

- **macOS and Linux only** (Windows refused). Workflow source is trusted like `hc` workers and can
  exercise operator authority; never run untrusted workflows. `node:vm` is used for deterministic
  replay, not as a security boundary. Compile, schema and replay run in separate supervised Node
  helpers without OS sandboxing or root/AppArmor system changes; retain minimal environment,
  bounded protocol, CPU/wall/heap and sampled tree RSS limits, termination and fail-closed
  monitoring. Refuse execution when required supervision assets, accounting or pinned tools are
  unavailable (`unsupported_platform`/`isolation_unavailable`/`resource_monitor_unavailable`); no
  optional sandbox mode or silent fallback.
- **Node.js `>=22.19.0`** everywhere: root/workspace `engines.node`, version guard, contract floors
  and CI job. Keep exact dependency pins (`@earendil-works/*` 1.7.0, `typescript` 7.0.2,
  `zod` 4.6.7, etc.) and update `package-lock.json` with every manifest change.
- **One authoritative history:** pi-durable transactions; no second scheduler/journal. Admission,
  operation intent/reservations/child task/projection, settlement/receipts/events and terminal state
  are each atomic. Source, compiled artifact, input, prompts and results stay private.
- **One writer:** only the v2 daemon opens `$ARGOS_V2_HOME/argos.sqlite` (default `~/.argos/v2/`,
  override `ARGOS_V2_HOME` or CLI `--home`). Home `0700`, files `0600`, token never on argv/logs/
  metadata/records/SQLite, private Unix socket + mutual challenge/response auth, OS-released lock.
  CLI and helper never open SQLite; `argos validate` is offline and never touches a home.
- **operator-approved commands (`ctx.exec`):** the optional policy `commands` map freezes each
  command's `argv` (direct spawn, no shell), `timeoutMs`, `write` mode and `allowArgs` (default
  false); `ctx.exec` accepts the same optional per-call `cwd` as `ctx.agent` (resolved real path
  checked against frozen/current `allowedProjectRoots` before launch, `policy_denied` when
  outside or escaping); the workflow names a policy command and may append bounded args only when allowed,
  otherwise `policy_denied` before launch. Nonzero exits are settled results with bounded
  `outputTail`/`outputTruncated`; timeout/failed start are typed failures with no implicit retry.
  Commands replay stored results, count against operation/attempt/worker/home limits, work in
  `ctx.parallel`, and use the durable checkout queue for `shared-checkout`. Daemon stop/crash
  while a command may have started suspends `launch_uncertain` without relaunch. `status`/`watch`
  show command name, time and exit code, never output.
- **hc only:** operator policy and runtime target validation accept only `"executor": "hc"` and
  canonical `hc/<template>` targets. Generic adapter interfaces and explicit in-process test seams
  remain for deterministic doubles only; never activate them through `policy.json`, CLI/env or the
  daemon.
- **Trusted workers; write is intent:** policy accepts `trust: "trusted"` and `write`
  `"read-only"`, `"shared-checkout"` or `"isolated-worktree"`. Calls opt in with optional SDK
  `write` (omitted/read-only = reader). The candidate `hc` adapter advertises `read-only` and
  `shared-checkout` with `enforcesReadOnly: false`/`enforcesWorktreeIsolation: false`; isolated
  worktree remains refused `write_mode_unsupported`, policy denial is `policy_denied` with
  frozen/current source, and no Claude permission switches or Herdr changes are added. `hc` runs
  with operator authority; a worktree is not a sandbox and readers are not confined. The grant
  applies to all authorized roles/roots in the home, so shared-checkout pilots need a dedicated
  narrow home with trusted templates and no second home on that checkout. Treat tests, generators
  and formatters that write as writers.
- **Per-call `cwd`:** `ctx.agent`/`ctx.exec` accept an optional bounded absolute `cwd` included in
  canonical replay arguments (legacy histories without `cwd` replay unchanged). Omitted uses the
  run project root; explicit `cwd` is resolved with `realpath` and checked against both frozen and
  current `allowedProjectRoots` before dispatch and each launch (`policy_denied` outside/escaping,
  no path echo). The frozen call project/checkout keys the queue, leases, attempt labels/adoption,
  cleanup and inspection holds/acknowledgement, so writers in distinct worktrees overlap while
  aliases/subdirectories of one worktree serialize; `isolated-worktree` stays refused.
- **Checkout coordination:** writers require a verified canonical Git worktree key (of the call's
  resolved `cwd`) and an exact admitted exclusive lease/generation/owner match before launch;
  readers alias to the same key.
  Durable monotonic-ticket queues admit reader batches before the oldest queued writer, consume no
  slot/attempt while waiting, and keep ownership through verified stop/cleanup and restart. A
  possible writer launch stopped without a valid outcome holds the checkout for inspection with no
  automatic retry; only authenticated `argos checkout acknowledge` bound to the current owner,
  generation, opaque checkout ref and verified termination releases that hold (leaving failure
  intact, never retrying/reset/clean/stash/commit). Legacy unmappable live owners bar writer
  activation until drained/reconciled; rollback revokes shared access first then drains/acks before
  any downgrade and preserves history/edits. Ownership spans one attempt including cleanup, not a
  phase lease; other homes/external terminals/shared refs/detached children are outside it.
- **Worker sessions (`ctx.session`, issue #56):** the workflow creates a session handle with
  `ctx.session({role, write?, cwd?, timeoutMs?})` and sends messages with
  `await session.send({prompt, output, timeoutMs?})`. Each send is its own durable `agent`
  operation/attempt/checkout lease with a fresh `hc` terminal that is removed before the next
  send; replay returns stored results and sends nothing again. The template must be explicitly
  opted in through optional policy `sessionTemplates` (canonical `hc/<template>` targets frozen
  at admission and rechecked against current policy; unlisted targets fail `session_unsupported`
  before launch). Session-capable templates receive `ARGOS_V2_SESSION_V1 <json>`
  `{prompt, resume, checkoutNotice}` and return a framed JSON body `{resume, output}` or
  `{sessionLost:true}`; the bounded private resume ID is stored only in private history and never
  projected by `status`/`watch`/events/gates or workflow results. The checkout is not held
  between sends, so continuation prompts warn that files may have changed. A lost session is a
  typed catchable `session_lost` failure with no automatic retry or replacement session; a failed
  send invalidates its handle and requires an explicit new handle, ordinary prompts may not begin
  (after leading whitespace) with the reserved `ARGOS_V2_SESSION_V1 ` prefix, and session sends
  never silently retry or duplicate after a lost reply/crash (adopt by labels or suspend
  `launch_uncertain`). Pre-#56 artifacts lack `features.agentSessions` and keep legacy replay.
- **Continue-from (`argos run --continue-from <runId>`, issue #57):** a new run keeps its own ID,
  frozen source/artifact, input, limits, policy snapshot and receipt, records the source run ID
  (part of the request digest/idempotency), and never mutates the source run. Admission refuses
  non-terminal sources or sources with active/unresolved workers or held checkouts
  (`run_active`), missing sources (`run_unknown`) and different project/checkout
  (`project_not_allowed`), rechecked inside the creation commit. Root replay lazily copies only
  settled successful old operations whose branch path/ordinal/kind/argument/schema digests match,
  committing them as settled history marked `copiedFromRunId` with no child task/worker; the first
  difference and later operations in that branch rerun, while independent `ctx.parallel` branches
  keep their own prefixes. Failed/pending/uncertain operations and `ctx.session` sends
  (private resume IDs) are never copied. Copy reuse reauthorizes against the new run's
  frozen/current policy and project/checkout, counts against the new run's operation/attempt
  budgets and replay cap, and copies results only (never files; operator must ensure the
  checkout agrees). `status` projects `continueFromRunId`/`copiedFromRunId` only.
- **Voluntary gates only:** mandatory human approval is refused (shared local account/token cannot
  prove human identity). A voluntary SDK gate is not a security control.
- **Gate comments:** `ctx.gate` accepts optional `withComment: true` and then resolves with the
  committed `{choice, comment}` (`comment: null` when omitted); without it `ctx.gate` returns the
  choice string. Comments are bounded at 4,000 characters and refused over the limit, never
  truncated. Comments remain private and are never projected by `status`/`watch`, events or
  `gates`. Legacy artifacts lacking `features.gateOptionsWithComment` keep pre-#55 gate option and
  result parsing.
- **Frozen run:** admission freezes source/artifact/versions/input/project/policy snapshot/limits.
  Restart/resume never re-compiles edited source or resets budgets; current policy/revocations are
  rechecked at every dispatch boundary. Logic changes require a new run.
- **No exactly-once claim:** lost replies adopt by unique verified labels or suspend
  `launch_uncertain` with an unresolved worker; never blind-relaunch; cancellation fences new
  dispatch but does not roll back already-crossed remote work.
- **Retention:** complete private run data and receipts for the run lifetime; no TTL, automatic
  purge, v1 purge path or public deletion API. Only transient owner-created files are reclaimed;
  stale staging/sockets are preserved for the explicit offline procedure in `docs/v2-security.md`.
  Backups/filesystem copies are outside Argos control.

## Repository layout

| Workspace | Package | Role |
|---|---|---|
| `packages/sdk` | `@thaodangspace/argos-sdk` | author SDK (`workflow`, restricted `z`, `ctx.*`, typed errors); zero deps; no Node/daemon imports |
| `packages/core` | `@thaodangspace/argos-core` | v2 durable/evaluator/daemon/RPC/hc adapter + shared `src/hc/{port,client,catalog}.ts`; ships `dist` + `assets/v2/{helper.mjs,native.c,argos-sdk.d.ts,argos-sdk-runtime.js}` |
| `packages/cli` | `@thaodangspace/argos` | `argos` bin (`bin.argos = dist/index.js`), `src/index.ts` + `src/v2/**`; RPC/offline client, never opens SQLite/sockets; only `src/v2/spawn.ts` imports `node:child_process` |

No source lives outside `packages/*`. TypeScript ESM, strict, `NodeNext` (relative imports need
`.js`). Core exports are deliberately narrow: `.` identity plus `./v2/{contracts,errors,evaluator,
rpc,daemon}`. The CLI imports only those subpaths. Core asset `assets/v2/native.c` is compiled at
runtime (unprivileged temp dir, unlinked after load) for lock and sampled RSS monitor; missing
compiler/headers/supervision assets or accounting fail closed.

Key core modules:
- `src/v2/{home,policy,limits,contracts,json,errors}.ts`: private home/identity, strict policy
  (six required keys plus optional `commands`), finite limits/ceilings, write-intent normalization, per-call grant/capability resolution,
  wire contracts/errors.
- `src/v2/evaluator/{supervisor,compiler,bridge,artifact,captures}.ts`,
  `src/v2/platform/{supervised,native,helper,lock,socket}.ts`, `assets/v2/helper.mjs` + runtime
  assets: supervised compile/schema extraction and deterministic replay; no user code in CLI/daemon.
- `src/v2/durable/{host,documents,admission,artifacts,receipts,continuation,root,history,
  transitions,budgets,events,worker,attempts,cancel,parallel,checkout,gates,sleep}.ts`: one
  pi-durable store/history,
  admission, fenced attempts, parallel branches, durable checkout keys/queue/leases/ownership,
  recovery/inspection holds, gates/timers, bounded events. `src/v2/platform/checkout.ts` is the
  bounded Git worktree resolver and private identity snapshot.
- `src/v2/adapters/{port,registry,hc,command,result,access}.ts`: v2 worker contract, per-call
  shared/exclusive access decisions, the only shipped hc adapter and the built-in local command
  adapter (`ctx.exec`, spawned through `v2/platform/helper.ts` with no shell) (`read-only` + candidate
  `shared-checkout`, both enforcement flags false); shared transport/catalog is
  `src/hc/{port,client,catalog}.ts` (never v1 adapter reuse).
- `src/v2/rpc/{protocol,client,summary,stream,wait,runs,decisions}.ts`,
  `src/v2/daemon/{owner,server,auth,lifecycle}.ts`: private Unix RPC, authentication, owner
  lifecycle, summaries/streaming.
- `src/v2/platform/socket.ts` is the only socket layout; `src/v2/daemon/owner.ts` wires lock,
  storage identity, token, host, recovery and idle/drain.

Import guards: `packages/core/test/v2/import-graph.test.ts` allows `node:net` only in
`hc/client.ts`, `v2/platform/socket.ts`, `v2/daemon/server.ts`, `v2/rpc/client.ts`; allows
`node:child_process` only in `v2/platform/helper.ts`; allows `@earendil-works/*` only in
`v2/durable/**`; forbids `node:sqlite`/retired v1 packages in `src`. `packages/cli/test/import-graph.test.ts`
enforces the CLI subpath allowlist and single child_process file.

## Commands

```sh
npm ci                 # reproducible install
npm run clean          # remove workspace dist/
npm run build          # clean-dist + tsc -b + chmod CLI bin
npm test               # process-free unit/integration suites across all workspaces
npm run typecheck      # tsc -b + every workspace test graph
npm audit --audit-level=high
npm run test:e2e       # built CLI/helper/socket/kill/restart E2E; excludes release suite
npm run test:package   # packs/installs all local tarballs, exact allowlists/assets/SDK typecheck/installed CLI
npm run test:v2:release # installed-tarball release suite (see below)
HC_BIN=/abs/path/hc npm run test:v2:hc  # opt-in real hc 0.1.23 smoke + W12 writer/reader (explicit provisioning)
npm run version:check  # lockstep versions/pins/Node floor; add tag for tag check
npm run version:bump -- patch   # maintainers only; writes all manifests + lockfile
```

Targeted runs after a build:
```sh
npx vitest run --project core packages/core/test/v2/<file>.test.ts
npx vitest run --project cli packages/cli/test/v2/<file>.test.ts
npx vitest run --config vitest.e2e.config.ts packages/core/test/e2e/v2/<file>.test.ts
npx vitest run --config vitest.v2-real.config.ts packages/core/test/e2e/v2/hc.real.ts
npx vitest run --config vitest.v2-release.config.ts
```

Test projects:
- **`npm test` (unit/integration, process-free):** `packages/core/test/v2/*.test.ts` (contracts,
  policy, commands, admission, history, lifecycle, worker, hc, parallel, waits, privacy, routing,
  import guards), `packages/cli/test/v2/*.test.ts` (validate, runs, gates, inspection, daemon unit),
  SDK contract tests, `packages/cli/src/index.test.ts`.
- **`npm run test:e2e` (`vitest.e2e.config.ts`):** real CLI/daemon/helper processes, sockets,
  crash/restart and security suites under `packages/core/test/e2e/v2/` (including `commands.test.ts`
  for `ctx.exec`) plus `test/hc/client.test.ts`,
  `cli/test/{publish,entry}.test.ts`. Serial file execution; fresh temp roots/homes; cleans children.
  It excludes `installed.test.ts`, `cold-start.test.ts`, `coexistence.test.ts` (release project).
- **`npm run test:v2:release` (`vitest.v2-release.config.ts`):** global setup (`fixtures/release-global-setup.ts`)
  packs SDK/core/CLI tarballs and installs one disposable fixture with isolated npm cache; then
  `installed.test.ts` (SDK typecheck/import, default/custom/--home v2 homes), `cold-start.test.ts`
  (20 simultaneous cold installed clients over two cold starts, owner count, duplicates, conflict),
  `coexistence.test.ts` (fake v1 sentinel home snapshot + default child `v2`, custom home, refused
  aliases, no v1 command/listener, no sentinel changes). Only installed `argos`/SDK are used; no
  real hc/v1/user home.
- **`npm run test:v2:hc` (`vitest.v2-real.config.ts`):** opt-in real `hc` 0.1.23 suite (two tests:
  sequential/review smoke plus W12 writer/reader on a disposable Git checkout). Requires explicit
  `HC_BIN` or documented host/VM path; missing prerequisite fails (never skips). Creates fresh
  private `/tmp/argos-v2-hc-real-*` roots, isolated `HOME`/`XDG_*`/`HC_SESSION`/socket, verifies
  the endpoint is under the temp root and not pre-existing, uses the deterministic local fixture
  template (including W12 writer/reader prompts and a separate ledger/marker), cleans only owned
  terminals/core/daemons/root. Never run real hc from `npm test`/`test:e2e`/`release`.

Automatic tests must never touch a real user home/install, real v1 state/database, real hc core/
session/socket, or network service. Route hc probing to an explicit absent private socket
(`HC_SOCKET`, temp XDG dirs) and inject deterministic in-process doubles where worker behavior is
needed. Do not add fault-injection env switches to shipped binaries. Optional contract tests may
fail if a required prerequisite is missing; no silent skip for required real evidence.

## Policy, limits and security details

- **Trusted workflow source:** workflow source is trusted like `hc` workers and can exercise
  operator authority; `node:vm` is deterministic replay, not a security boundary. Never run
  untrusted workflows. Supervised helpers retain minimal environment (no RPC token), private work
  directory, bounded frames, CPU/wall/heap/sampled RSS limits, termination/fail-closed monitoring,
  import checks, `Math.random` rejection and `Date`/`Intl`/`performance` VM restrictions; frozen
  artifacts/history/versions/budgets/resume and worker policy are unchanged.
- `<v2-home>/policy.json`: strict JSON (`version: 1`, required `allowedProjectRoots`, `roles`,
  `workers`, `approvals`, `limits` plus optional `commands`), `0600` regular non-symlink <=64 KiB
  in a `0700` owned real home. Unknown/missing required keys fail `policy_invalid`; commands
  declare `argv`, `timeoutMs`, `write` and optional `allowArgs` (default false). `workers.write` is `read-only`, `shared-checkout` or
  `isolated-worktree` (a home-wide maximum for all roles/roots; calls opt in separately). All
  limits required positive finite ints <= ceilings.
  Defaults/ceilings: 100 operations, 12 fan-out, 3 concurrent/run, 6/home, 2 attempts/call, 24 h
  deadline, 8 h/attempt ceiling (30 min documented example), 2 s eval CPU, 5 s eval wall, 30 s
  compile, 256 KiB source, 64 KiB JSON/
  result, 1 MiB frame, 16 MiB replay/run, schema 16/256/16 KiB, event 8 KiB/500 (terminal reserve 1),
  16 pending gates, sampled 256 MiB workload-tree RSS (decision B; not hard cap; unavailable/incomplete
  accounting fails closed; explicit hard cap refused `hard_tree_rss_cap_unsupported`). Reserve
  `TERMINAL_FAILURE_RESERVE_BYTES` 4096 and `TERMINAL_FAILURE_RESERVE_EVENTS` 1 before dispatch.
  Gate comments are capped at 4,000 characters (oversized refused `invalid_request`/`invalid_params`,
  never truncated).
  Program options and per-call `timeoutMs` (`ctx.agent`/`ctx.exec`) may only narrow
  (`limit_broadening` above policy before launch); the run deadline still wins and durable attempts
  keep original `startedAt`/frozen `attemptMs` across restart. Artifacts carry
  `features.agentOptionsTimeoutMs` so pre-#53 histories ignore extra agent `timeoutMs` (legacy
  replay) and `features.gateOptionsWithComment` so pre-#55 gates keep legacy option/result parsing.
  Required cost cap refused `resource_limit_unavailable`; `hc` reports no usage/cost.
- Stable codes live in `src/v2/errors.ts` and `docs/v2-policy.md`/`docs/v2-security.md`; callers
  match `code`, never message. Exit mapping in `packages/cli/src/v2/output.ts` (0 success, 1 runtime/
  terminal, 2 usage/validation, 3 daemon/auth, 4 wait timeout; `daemon.ts` maps home_invalid/home_
  permissions/invalid_request to 2 where noted). `request_conflict` is validation exit 2.
- `hc` only: `V2_PUBLIC_POLICY_EXECUTORS`/`V2_PUBLIC_WORKER_EXECUTORS` = `["hc"]`; own-key role
  lookup; `validateWorkerTarget`/`freezeWorkerAttemptIdentity`/`assertWorkerAdapterCapabilities`
  repeat target rules before external I/O. Internal deterministic test doubles may pass the explicit
  in-process `internalTestPolicyExecutors`/`allowedExecutors` seam only in tests. `hc` access modes
  are `read-only` and `shared-checkout`; isolated requests are refused and policy denial is never
  downgraded. Legacy history write intent is read-only; no downgrade/reset/clean/stash/commit in
  recovery, no publication/rollout/Linux-changing operator `hc` install or real operator session.
- Sentinels in source/input/prompt/result/transport env must never appear in CLI stdout/stderr
  (except explicit terminal `wait` result), `status`/`ls`/events/errors/metadata/token/policy/
  identity/fake ledgers; compiler diagnostics bounded (`error TS#### at line:col`) with no source/
  literal echo. Private SQLite is `0600`; no credentials in records; detached daemon spawn uses
  allowlisted env (strips `ARGOS_*`, secrets, proxies, credentials; keeps safe runtime + hc routing
  vars). No token on argv, in metadata or SQLite.
- Retain complete run data/receipts for run lifetime; no automatic purge/deletion. Explicit offline
  deletion procedure requires reconciling unresolved workers first, verifying exact home, checking
  backups/copies, final stop + fresh passive `daemon status`/`stop` + lock/ps/socket checks, then
  deleting only verified home (`docs/v2-security.md` section 4). Never run auto-starting commands
  after final stop. Stale staging files/sockets are preserved. Do not alter existing operator
  installations or `scripts/local-restart.sh` (tracked user-owned local script, no v2 npm hook).

## Distribution, versioning and release workflow

- Three published packages in publish order **SDK → core → CLI**, lockstep `version`, exact internal
  pins (CLI → core, core → SDK), `publishConfig.access=public`, `license=MIT`, `engines.node
  >=22.19.0`, `files` allowlists (core includes four assets). `packages/cli/README.md`,
  `packages/core/README.md`, `packages/sdk/README.md`, root `README.md`, LICENSE copies identical.
- `scripts/check-version.mjs` verifies manifests/pins/Node floor/tag (tag only from explicit arg or
  `GITHUB_REF` under `refs/tags/`). `--require-v2-release` requires stable `X.Y.Z` major >= 2 and is
  invoked before build in every workspace `prepublishOnly`, root `release:publish`, and release
  workflow resolve/publish steps. `scripts/bump-version.mjs` supports patch/minor/major/dry-run.
- CI (`.github/workflows/test.yml`): one `ubuntu-latest` job on Node `22.19.0`; runs version guard, `npm test`, typecheck, audit high, package
  smoke, E2E and `test:v2:release`. No UI commands.
- Release workflow (`.github/workflows/release.yml`): `resolve` probes all three packages +
  GitHub release with `scripts/release-resolve.mjs` (fail-closed except explicit npm E404/ETARGET
  not-found; `--prefer-online`; present/absent/partial/repair/dry-run; `--verify-published` retries
  delayed registry reads 40×15 s and fails after window); `publish` sits behind `npm-publish`
  environment approval, runs all gates including `test:v2:release`, OIDC/token preflight, publishes
  missing sides only in SDK→core→CLI order with `--provenance`, verifies readability, attaches
  tarballs with integrity check and creates tag/GitHub release only for all three packages. Never
  call real publication from a test; keep guards and order intact. `npm run release:publish` is the
  by-hand equivalent behind the same guard.
- Phase 19 evidence lives in `docs/v2-release-evidence.md`; update it from actual runs (OS, arch,
  Node/npm/hc versions, exact commands, pass/fail, counts, limitations/red gates). Missing platform/
  real-adapter/crash evidence is a failed gate, not a skip. Never invent results or authorize release.

## Working conventions

- Keep `docs/argos-v2.md` approved scope (hc only) and `docs/v2-security.md`/`policy.md` in sync with
  behavior. Update README/clean-start/architecture/AGENTS when packaging, commands, tests or
  invariants change. Writable-worker evidence and operator pilot/rollback guidance live in
  `docs/v2-release-evidence.md`, `docs/v2-hc-smoke.md`, `docs/v2-clean-start.md` and
  `docs/v2-writable-workers-evidence.md`; root and three package READMEs stay identical copies.
- Test refused paths and success; wait on named barriers, not sleeps; clean children/temp homes;
  assert durable state after reopen and launched count from independent ledger when relevant.
- Never use `ARGOS_*` credential values in tests; use synthetic sentinels and private temp roots.
- Run `npm run build` before E2E/package/release suites (package exports point at `dist/`). Keep
  `npm test` process-free. Report exact commands/results; do not commit/publish unless explicitly
  requested.
