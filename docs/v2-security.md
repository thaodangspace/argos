# Argos v2 security, privacy, retention and recovery

2026-12-24 · Phase 17 evidence and operator security contract · **Scope: `hc` is the only v2
backend (approved 2026-12-24); Paseo and Rex ports are deferred.**

This document records the security model, private-data boundaries, retention/deletion procedure,
resource limits, recovery guarantees and remaining risks for Argos v2. It complements
[`docs/argos-v2.md`](argos-v2.md), [`docs/v2-policy.md`](v2-policy.md),
[`docs/v2-cli.md`](v2-cli.md) and [`docs/v2-hc-smoke.md`](v2-hc-smoke.md).

**Trusted workflow source (#50, 2026-12-30).** Workflow source is trusted like `hc` workers and
can exercise the operator's authority; never run untrusted workflows. `node:vm` is used for
deterministic replay, not as a security boundary. The earlier OS-confined helper design is
superseded: compile, schema extraction and replay run in separate supervised Node helper
processes without OS sandboxing, root or AppArmor changes. Minimal environment (no RPC token),
private work directory, bounded frames, CPU/wall/heap and sampled tree RSS limits, termination and
fail-closed monitoring, determinism restrictions and frozen-artifact/history compatibility are
retained. There is no optional sandbox mode or silent fallback.

## 1. Authority and trust boundary

- **One writer, one private home.** Only the v2 daemon opens `$ARGOS_V2_HOME/argos.sqlite` (default
  `~/.argos/v2/`, overridden by `ARGOS_V2_HOME`). The home is `0700`, owned by the operator;
  SQLite and side files (`-wal`/`-shm`), the storage identity marker, `policy.json`, the daemon
  token and `daemon.json` are `0600`. The CLI and UI are RPC clients; the CLI never opens SQLite.
  v1 state (`$ARGOS_HOME/argos.sqlite`, `token`, `serve.pid`, `worktrees/`, schedules) is never
  read, migrated, repaired, chmodded or deleted by v2; a v1 home or unsafe path supplied as the
  v2 home is refused before storage is touched.
- **Operator policy is the only authority.** `<v2-home>/policy.json` (version 1; six required keys
  plus optional `commands`) supplies allowed real project roots, roles/commands, worker
  trust/write intent, voluntary-only approvals and finite limits. No project file, workflow
  source, input or request option can grant authority. Role and command lookup are own-key on
  null-prototype maps; inherited names are denied.
- **Approved local commands (`ctx.exec`).** The operator names every permitted command with a
  frozen `argv`, `timeoutMs`, `write` mode and optional `allowArgs` (default false). The daemon
  spawns the resolved argv directly (`shell: false`) in the run's project root; the workflow
  cannot supply a program or shell syntax, only a policy command name and, when explicitly
  allowed, bounded appended arguments. Frozen and current command definitions must match or the
  command is refused `policy_denied` before launch; disallowed arguments, unknown commands and
  removed definitions never launch. Commands run with the operator's local authority in the
  daemon's sanctioned environment with every `ARGOS_*` variable stripped and no sandbox beyond
  an ordinary process; only approve trusted commands. The retained end of combined output is
  bounded (at most 8 KiB, further trimmed to the frozen result bound) and stored only in private
  replay history; `status`/`watch`/events expose only command name, timing and exit code, never
  output. `shared-checkout` commands use the same durable checkout queue/lease/generation as
  writable workers; writer ownership is held through cleanup/restart. A daemon stop or crash while
  a command may have started never silently relaunches it: restart suspends `launch_uncertain`
  with an unresolved worker (a writer keeps its checkout ownership) until operator reconciliation.
  Timeout/failed-start failures are typed operation failures with no automatic retry; nonzero
  exits are ordinary settled results.
- **`hc` only.** Public operator policy accepts `executor: "hc"` with a canonical
  `hc/<template>` target only; `paseo`/`rex`/unknown executors, mismatched target prefixes and
  unsafe templates are `policy_invalid`. Runtime validation (`validateWorkerTarget`,
  `freezeWorkerAttemptIdentity`, `assertWorkerAdapterCapabilities`, `adapterTargetExecutor`)
  repeats the executor-prefix/template rule before external I/O. `V2HostOptions.
  internalTestPolicyExecutors` and explicit helper options are an internal seam for deterministic
  in-process test doubles (including mixed-access safety tests); the CLI, daemon and operator
  policy never set it.
- **Trusted workflow source.** Workflow source is trusted like `hc` workers and can exercise the
  operator's authority; never run untrusted workflows. `node:vm` is for deterministic replay, not a
  security boundary. Supervised helper separation is an out-of-process resource and robustness
  boundary with a minimal environment (no RPC token) and fail-closed limits, not an OS sandbox;
  there is no optional sandbox mode or silent fallback.
- **Trusted workers only; write mode is intent, not a sandbox.** Only `trust: "trusted"` is
  accepted; `untrusted`/`isolated` are refused `worker_isolation_unsupported`. The candidate policy
  accepts `write` `read-only`, `shared-checkout` or `isolated-worktree` (any other value is
  `write_mode_unsupported`); the grant is the home-wide maximum for all authorized roles/roots and
  each call opts in with optional SDK `write` (omitted/read-only = reader). The candidate `hc`
  adapter advertises `read-only` and `shared-checkout` with `enforcesReadOnly: false` and
  `enforcesWorktreeIsolation: false`; it still refuses `isolated-worktree` before launch. Policy
  denial (`policy_denied`) is distinct from adapter capability refusal (`write_mode_unsupported`).
  `hc` runs as the operator on the host, and a Git worktree separates checkouts but does not
  restrict credentials or system access. Role names, prompts, post-run Git comparisons and reader
  intent do not enforce read-only access; tests, generators and formatters that write count as
  writers. Pilot shared-checkout only in a dedicated narrowly rooted home with trusted templates
  and no second home on the same checkout, using normal permissions/timeouts/settings (no injected
  Claude permission switches, no Herdr Core changes).
- **Continue-from privacy and safety (issue #57).** `--continue-from` only reads an immutable
  terminal source run in the same verified project/checkout; the source run, history and checkout
  are never mutated. It is refused `run_active` while the source is active or has an active worker,
  unresolved worker or held checkout, `project_not_allowed` for a different project/checkout and
  `run_unknown` when missing. Only settled successful results whose operation kind/arguments/schema
  match are copied into the new run's private history, with no worker, command, gate decision or
  sleep wait started; failed/pending/uncertain results are never copied and `ctx.session` sends are
  never copied so private resume IDs and session context are not transferred. Copied operations
  are reauthorized against the new run's frozen snapshot and current policy/project/checkout and
  consume the new run's operation/attempt budgets and replay cap. Status projects only the source
  run ID and per-operation `copiedFromRunId`; copied prompts, results and gate comments remain
  private, and the operator must ensure the checkout agrees with copied results because files are
  never restored or rewritten.
- **Voluntary gates only.** Mandatory human approval is refused
  `mandatory_approval_unsupported`: a shared local account and bearer token cannot prove human
  identity. A voluntary SDK gate is workflow logic, not a security control.
- **Private session resume IDs (issue #56).** Worker-returned session resume IDs are bounded
  private opaque values stored only in private replay history (session-send arguments and the
  settled entry's private `sessionResumeId`); they are never included in workflow results,
  `status`/`watch`/events/gates projections, error messages or logs. Continuation prompts carry the
  private resume ID in the session-capable template prompt envelope; templates are explicitly
  opted in by the operator through `sessionTemplates`, and unlisted targets fail
  `session_unsupported` before launch. Ordinary prompts beginning (after leading whitespace) with
  the reserved `ARGOS_V2_SESSION_V1 ` prefix are refused before launch, and a failed send
  invalidates the session handle so continuation requires an explicit new handle. A lost session is a typed
  `session_lost` failure with no automatic replacement; session sends never retry or duplicate
  after a lost reply or crash.
- **Auth and endpoints.** The daemon binds a private Unix socket inside the `0700` home with a
  per-home 32-byte random token file (`0600`), mutual challenge/response proofs with fresh nonces
  and timing-safe comparison; the token is never on argv, in metadata, in SQLite, in workflow
  records, in a response or in stderr. A wrong token/home/protocol or a live foreign socket is
  refused without spawning or replacing metadata. The detached CLI launcher passes only an
  allowlisted environment (runtime paths, locale, pinned hc routing variables) and `--home`;
  every `ARGOS_*`, secret, proxy and credential variable is stripped.

## 2. Private data: what is persisted, what is exposed

| Data | Classification | Where it lives | Public/default handling |
|---|---|---|---|
| Workflow source, compiled artifact, input schema, parsed input/options, prompts, agent results, command output tails, failed attempt details, gate decision records, copied results/private gate comments from `--continue-from` | **Private** | `argos.sqlite` (`0600`) inside `0700` home; artifact/run/history documents (the immutable source run is only read) | Never in `run.status`, `run.list`, watch events, `daemon.json`, policy/identity marker, logs or error text. Status exposes only `continueFromRunId`/`copiedFromRunId`; only the explicit authorized `run.wait` result returns the terminal value |
| Complete replay history, budget counters, attempt identities/handles, resolution mode, checkout identity/lease/generation/acknowledgement, unresolved workers | **Private** | History and capacity documents in `argos.sqlite` | Projected to bounded operations/attempts/targets/timing/counters/unresolved list plus resolved mode, waiting/held reason, blocking run/attempt when assigned, generation, opaque checkout reference and both enforcement flags; absolute paths, prompts/diffs/results, arguments/schemas omitted |
| Receipts (request digest, ids), run index, gate documents (including decision comments), bounded event window | Mixed | `argos.sqlite` (`0600`) | Events carry only cursors, operation keys/kinds, attempts, targets, gate ids/choices/decision, timings and terminal status/code. Gate questions/choices/decision metadata are public through `gates`/`status`; gate comment text is private and never appears in `status`, `watch`, events or `gates` |
| Operator policy, home identity marker, token, daemon metadata | Operator/config | `0600` files in `0700` home | Policy/marker contain no workflow data or credentials; metadata has no token; token file is `0600` |
| Transient helper work/tool directories, native addon build dir, token/metadata staging files | Transient | OS temp dir (`0700`) or private home staging name | Owners remove their own transient files in `finally`/on failure; a failed native-directory removal retains the path for exit retry. Stale/crashed staging files are preserved for explicit offline deletion (section 4) |

- **Sentinels and errors.** Synthetic sentinel values placed in source, input, prompt, result and
  transport configuration do not appear in CLI stdout/stderr (other than the explicit terminal
  wait result), watch events, `status`/`ls`, daemon metadata, token, policy, identity marker, fake
  launch ledger, error records or compilation diagnostics. Compiler diagnostics are reduced to
  bounded `error TS#### at line:col`/policy-location lines; no source fragment, literal or
  identifier is echoed. Unknown option keys are refused with a bounded generic diagnostic.
- **No credentials in workflow records.** `hc` uses no stored credential in v2; the daemon token
  is not copied into any document. Environment values never enter run records; `ARGOS_*`,
  `ARGOS_PASEO_PASSWORD` and other secrets are stripped from detached daemon spawn.
- **Unresolved workers.** A launch that may have crossed transport is adopted only by unique
  verified labels; ambiguity/unreadable scan suspends `launch_uncertain` and records an
  unresolved worker separately. Before crossing, the nonsecret digest of the verified effective
  `hc` endpoint/session is persisted with the attempt; on restart adoption, polling, relaunch
  and destructive cleanup fail closed on a changed or missing route (preserving reservations for
  later reconciliation on the original route), an unknown machine is always unresolved, and
  missing identity fails closed for unverified legacy live attempts. Confirmed cleanup clears
  only that attempt's current unresolved record atomically while retaining the attempt history.
  Cancellation never claims remote rollback; operator cleanup of the named worker is explicit.
- **Per-call `cwd` (issue #52).** `ctx.agent` and `ctx.exec` may carry an optional bounded absolute
  NUL-free `cwd`. Before dispatch and before each launch the daemon resolves `realpath` and checks
  it against both the frozen allowed roots and current `allowedProjectRoots`; an outside path or a
  symlink resolving outside is refused `policy_denied` without echoing the path. Omitted `cwd`
  keeps the run project root. `cwd` is part of replay arguments (old histories replay unchanged),
  and the frozen resolved call project/checkout binds attempts, queue entries, adoption, cleanup
  and inspection holds/acknowledgement to the call's worktree instead of the run root.
- **Checkout ownership, holds and recovery (writable workers candidate).** Coordination uses both
  the canonical Git worktree path key of the call's resolved `cwd` (symlinks/subdirectories collapse; distinct linked worktrees
  differ; non-Git writers refuse) and the exact root filesystem identity (`dev:ino`, captured as
  bigint decimal text without Number coercion). Two requests conflict when their path keys are
  equal or their exact root identities are equal, so bind-mounted aliases of one directory and an
  active worktree renamed while a worker retains its cwd queue/serialize, while a same-path
  directory replacement still conflicts by path. One durable home queue and exclusive owner
  lease/generation per attempt coordinate cooperating workers, checked again at launch; the frozen
  route binding is part of that identity (non-null attempt and lease route digests must equal each
  other and the verified current adapter route before dispatch, while a pre-binding `null` asserts
  nothing and is bound on both records during the crossing; any non-null mismatch fails closed
  before external I/O). Waiting consumes no slot/attempt; declared-intent readers (omitted or
  explicit `read-only`) may overlap under either ordinary `workers.write` grant even on an adapter
  that does not enforce read-only, but never overlap an exclusive writer or inspection hold; old
  persisted exclusive reader reservations remain exclusive conservatively; queued writers precede
  late readers across aliases and
  restart, and active-worker counts are incremented and decremented per canonical path key while
  exclusion counts every conflicting lease, so alias readers release exact counts without phantom
  entries. Ownership is held through verified stop/cleanup and restart; a result frame, cancel
  reply, missing listing or timeout alone never proves stop. A possible writer launch that stopped
  without a valid outcome holds the checkout for inspection, suppresses automatic retry, and
  remains discoverable after restart. Only an authenticated
  `argos checkout acknowledge --run <id> --attempt <id> --generation <n> --checkout <opaque-id>`
  bound to the exact current held owner, generation, checkout reference and durable verified
  termination releases that hold; it leaves the attempt failed and is not a retry. Wrong, stale,
  duplicate, mismatched, live or unverified-stop requests fail `request_conflict` (validation exit
  2) without mutation; a stale acknowledgement cannot release a newer owner. Acknowledgement
  re-resolves the current identity and requires exact path key and root identity match, so an
  alias, path or inode change never releases the hold. The opaque checkout reference is a
  home-keyed SHA-256 of the private canonical key and exact root identity, never a public absolute
  path. On startup the home rebuilds leases from authoritative history snapshots and reconstructs
  old queue records before accepting work without inferring legacy historical identity from the
  current project path (a renamed or replaced path cannot prove an old owner): every live legacy
  owner without a versioned snapshot retains its old path key with no inferred root identity,
  conflicts conservatively with every scope, and raises a home-wide writer barrier until all such
  owners verifiably drain. Multiple legacy owners on distinct old paths may coexist safely under
  the barrier, stable path keys remain fenced, and contradictory verified owners fail closed. A
  conservative recovered legacy lease carrying an assigned root id clears only on exact
  path-key/generation/verified-stop match, preserving unrelated generations and barrier entries
  and waking queued successors without a restart. Argos never resets, cleans, stashes, commits or discards checkout edits automatically.
  Rollback revokes `workers.write` to `read-only` first, confirms queued writers cannot launch,
  drains/reconciles existing owners, inspects/acknowledges verified holds, and never downgrades a
  daemon while unresolved live/incompatible writer records remain; private history and checkout
  edits are preserved. Ownership covers one attempt including cleanup, not a phase lease; other
  runs may intervene, and external terminals, other homes, shared Git refs and detached child
  processes are outside this guarantee. Legacy live owners without snapshots raise a home-wide
  writer activation barrier until drained/reconciled and their identity is never inferred from the
  current project path.

## 3. Supervision, defensive validation and bounds

- **Workflow source is trusted and is never parsed/executed in the CLI or daemon.** Workflow
  source is trusted like `hc` workers and can exercise the operator's authority; never run
  untrusted workflows. `node:vm` is for deterministic replay, not a security boundary. Compilation,
  schema extraction and replay run in a fresh supervised Node helper process launched directly from
  the daemon host (macOS/Linux; no OS sandbox, namespace/chroot/mount/seccomp mechanisms, root or
  sysctl/AppArmor changes). Each launch has a fixed minimal environment (`LANG=C`, `LC_ALL=C`,
  `TZ=UTC`; no RPC token or inherited secrets), a private per-run tool/work directory removed on
  every path, a bounded single-use frame channel, V8 heap and OS CPU limits (`evalCpuMs` for
  evaluation via `/bin/sh` `ulimit -t`, fail-closed if not installed), compile/wall watchdogs and a
  sampled 256 MiB aggregate workload-tree RSS monitor behind a pre-execution barrier (the helper
  cannot read its request until a valid monitor sample exists). Unsupported hosts or missing
  pinned helper/compiler assets, launcher tools, native compiler/Node-API headers or unavailable
  accounting fail closed (`unsupported_platform`/`isolation_unavailable`/
  `resource_monitor_unavailable`); there is no optional sandbox mode or silent fallback. No project
  module, tsconfig, plugin or arbitrary import resolves; only the pinned SDK and pinned compiler
  assets are available. The shipped `assets/v2/native.c` addon for the home lock and RSS monitor is
  compiled at runtime in an unprivileged private temp directory and unlinked after load.
- **Evaluation is deterministic and bounded.** The deterministic `node:vm` context exposes no
  filesystem, network, environment, subprocess, real clock, randomness, timers or code generation;
  only the pinned SDK runtime is available. Import checks, `Math.random` rejection and VM
  restrictions including `Date`, `Intl` and `performance` are preserved. Source policy rejects
  forbidden imports, ambient APIs, direct async APIs/native races, unsupported closures, shared
  mutation, floating promises and schema hook features at compile/admission rather than only at
  execution. Frozen artifacts, history, versions, budgets, resume and worker policy remain
  compatible.
- **Daemon-side validation.** The daemon re-validates every command/outcome envelope, operation
  identity/key/branch/ordinal/argument digest/schema digest, branch history, run/invocation IDs,
  cancellation fence, frozen grants/current policy intersection, worker identity/target and
  result schema/bounds. Evaluator replies with wrong invocation/run identity, malformed frames,
  stale channels or unsupported codes are refused; `try/catch` cannot intercept fatal policy,
  cancellation, nondeterminism or resource failures.
- **Cancellation and late results.** Cancellation commits a durable fence shared with launch
  initiation; no launch can begin after it, and already-crossed launches are reconciled as
  in-flight/unresolved. The supervised replay helper receives the root task cancellation signal and
  kills its supervised process group on cancellation; late evaluator or worker results are rejected
  and cannot change a terminal status.
- **Limits at exact boundaries (reject, never truncate).** Policy validation enforces finite
  positive integers at/below the ceiling (`limit_exceeds_ceiling` above; `limit_broadening` for
  request options above policy); program options may only narrow. Enforced ceilings include:
  source 256 KiB, JSON value 64 KiB, IPC/RPC frame 1 MiB, result 64 KiB, replay 16 MiB per run,
  schema depth 16/nodes 256/bytes 16 KiB, event 8 KiB/500 queued (499 ordinary + 1 terminal
  reserve), 100 SDK operations, 12 fan-out, 3 concurrent workers per run, 6 per home, 2 total
  attempts per call, 16 pending gates, 8 h per attempt ceiling (30 min documented example), 24 h
  run work deadline (the clock stops only during a gate-only wait and resumes with the same
  remaining budget after the decision, durable across restart; workers, commands and sleeps keep
  it running), 4,000-character gate comments (longer values are refused before commit, never
  truncated), 2 s OS eval CPU, 5 s eval wall, 30 s compile, sampled
  256 MiB aggregate workload-tree RSS threshold. Per-call `timeoutMs` can only narrow the policy
  `attemptMs` (`limit_broadening` above policy, before launch); the run deadline still wins when it
  comes first, and a durable attempt retains its original start time and frozen limit across
  restart. Pre-#53 artifacts lack `features.agentOptionsTimeoutMs` and ignore an extra `timeoutMs`
  agent option property (legacy histories replay unchanged). Pre-#55 artifacts lack
  `features.gateOptionsWithComment` and keep legacy gate option/result parsing (choice strings).
  `TERMINAL_FAILURE_RESERVE_BYTES` = 4,096 and `TERMINAL_FAILURE_RESERVE_EVENTS` = 1
  are reserved before dispatch so the terminal failure can always be recorded. Event retention
  is bounded independently of complete history; a long-lived run replays and completes after
  old events expire (`cursor_expired` requires an explicit fresh snapshot).
- **RSS monitor caveat.** Under operator decision B the 256 MiB workload-tree RSS threshold is a
  sampled monitor (20 ms interval), not a hard kernel cap; transient overshoot above the
  threshold and non-guaranteed polling latency are accepted. Unavailable accounting refuses
  `resource_monitor_unavailable` before launch with zero launches; incomplete/missing/zero
  accounting while active aborts the whole tree. An explicit hard-only requirement is refused
  `hard_tree_rss_cap_unsupported`.

## 4. Retention and deletion

**Retention policy.** Argos v2 retains complete run data and receipts for the run lifetime: frozen
artifact, input, options, history (prompts/results/attempts/digests), gate documents, request and
gate-decision receipts, bounded operator events and the run index. There is **no TTL, automatic run
deletion, v1 purge path or new public deletion API** in Phase 17. `argos db purge` remains a v1
command and never touches v2 storage. Complete history is retained even when old operator events
expire from the bounded event window.

**Automatic reclamation is narrow and provenance-based.** Only transient objects owned by the
process that created them are removed automatically: helper work/tool directories and the native
addon temporary build directory are removed on every success/failure path (a transient removal
failure retains the directory path in the cache so the registered exit cleanup retries), and a
token/metadata atomic staging file is removed by its owning process on its own failure path.
Nothing is scavenged by filename pattern on a later owner start: stale staging files
(`daemon.token.argos-tmp-<pid>-<hex>`, `daemon.json.argos-tmp-<pid>-<hex>`) or dead temporary
sockets (`d.<hex>`) left by a crashed process, and every other unrecognized file or socket, are
preserved for the explicit offline procedure below. Owner startup verifies the existing v2
storage identity marker under the exclusive home lock **before** inspecting, replacing, cleaning
or otherwise touching any home entry; a refused foreign or markerless existing database leaves
every matching file, metadata and socket untouched.

**Safe explicit offline deletion of a stopped, verified v2 home.**

1. **Reconcile unresolved remote workers and checkout holds first, while an owner can answer.** Read
   `argos status <runId> --json` for every run and enumerate `unresolvedWorkers` and held checkout
   requests (mode/reason/blocking run and attempt/generation/opaque checkout ref). `status` (like
   `run`, `ls`, `wait`, `watch`, `cancel`, `resume`, `gates`, `decide` and `daemon start`) may
   auto-start an owner, so this step must happen **before** the final stop; if the owner is
   already stopped, explicitly start one only for this reconciliation and then include it in the
   final stop below. A crossing/uncertain launch may still have a live `hc` terminal on the host;
   use the operator's `hc` tooling (matching the recorded bounded name and labels `argos/v2/*`) to
   inspect, answer/kill and remove only owned terminals. For a verified held writer, inspect the
   actual checkout and use `argos checkout acknowledge` only when termination is verified; never
   reset/clean/stash/commit or discard edits to shorten the procedure. Deletion of the v2 home
   cannot stop or roll back an external worker, and Argos never claims that it did.
2. **Verify the exact v2 home.** Resolve the path (`realpath`) and confirm it is the intended
   private `0700` v2 home matching `ARGOS_V2_HOME`/`~/.argos/v2`, not `$ARGOS_HOME`, not an
   ancestor of v1, and that `argos-v2-identity.json` matches that directory incarnation. Check
   `policy.json` and ownership.
3. **Check backups and copies.** `argos.sqlite`, `-wal`/`-shm`, deleted files, filesystem
   snapshots, APFS/volume snapshots, Time Machine/cloud sync copies, VM images or disk clones
   outside the v2 home may still contain source, inputs, prompts, results, receipts and the
   daemon token. Deleting the live home does not erase those copies; rotate/delete them separately
   under the operator's own retention policy.
4. **Final stop, then fresh passive verification immediately before deletion.** Run
   `argos daemon stop --json` (or let idle exit finish). **No auto-starting command may run after
   this point** — not `run`, `ls`, `status`, `wait`, `watch`, `cancel`, `resume`, `gates`, `decide`
   or `daemon start`, because any of them can recreate a live owner and its files. Only the
   passive `argos daemon status --json` and `argos daemon stop --json` probes (which never spawn,
   start or create a home) are permitted. Immediately before deletion perform a fresh passive
   check: `argos daemon status --json` reports `running: false`; `ps` shows no process whose argv
   names the verified home path; the private socket path has no live listener; and the home lock
   (`daemon.lock`) is unheld according to a passive lock probe (for example `lsof --
   "$VERIFIED_V2_HOME/daemon.lock"`, an equivalent descriptor/proc check, or a non-starting native
   lock probe that releases immediately). Any lock holder, live listener or newly recreated
   owner/endpoint aborts deletion until it is stopped and the fresh passive checks pass again.
   Do not stop or delete a v1 server as part of this procedure.
5. **Delete the verified directory only.** After steps 1–4, remove exactly the verified v2 home
   path (for example `rm -rf -- "$VERIFIED_V2_HOME"` after confirming the variable). It removes
   `argos.sqlite`, WAL/SHM, markers, policy, token, daemon metadata, socket/lock/staging files and
   any orphan helper temp paths inside the home. Remove leftover OS temp helper directories named
   `argos-v2-*` in `TMPDIR` only if they are yours and no helper process is alive; an interrupted
   helper run may leave one until OS temp cleanup.
6. **Filesystem limitations.** Ordinary unlink/delete is not a secure erase: SSD wear levelling,
   copy-on-write filesystems, journaling/WAL, snapshots and backups can retain bytes beyond
   operator reach. SQLite WAL pages may preserve deleted values until checkpoint/rewrite; full
   secure erasure requires filesystem/device-level tools beyond Argos. v1 data is untouched by
   this procedure; drain or stop v1 separately if desired.

## 5. Recovery and §9 evidence

Deterministic E2E recovery evidence uses only private temp homes, deterministic fake `hc` ports
and an independent append-only launch ledger (no real `hc` core, model, network or v1 state):

- **Kill matrix for `hc` with independent ledger** (`packages/core/test/e2e/v2/recovery.test.ts`):
  - kill after intent barrier → zero ledger launches; restart → exactly two launches (one per
    step), distinct names/operation labels, no duplicate work.
  - kill after remote creation before the launch reply → one ledger launch recorded; restart
    adopts the uniquely labelled terminal and completes with exactly two launches total; the
    adopted address was created once and cleanup ends `done`.
  - kill after first settlement barrier → one ledger launch; restart replays the stored first
    result without relaunching it and launches only the second step (two launches total).
- **Edited source, missing/restored runtime, SDK mismatch, revoked role, unavailable executor**
  (`recovery.test.ts`): a run admitted with a missing `hc` adapter suspends `adapter_missing`;
  editing the source file while suspended never replaces the frozen artifact; reopening with the
  adapter missing refuses resume `version_incompatible`; a distinct incompatible SDK refuses
  resume `version_incompatible` and keeps the run suspended; an incompatible runtime separately
  refuses resume `version_incompatible` and keeps the run suspended; every refused resume records
  zero launches; reopening with matching runtime + adapter validates and recovers the original
  artifact and completes with the original result. Revoking the role while suspended refuses
  resume `policy_denied`, records no launch, and after restoring the policy the same history
  completes. Suspension can never bypass a mismatch or a revoked grant.
- **Privacy, hostile workloads and sentinels** (`packages/core/test/e2e/v2/security.test.ts`):
  real CLI/daemon + supervised compiler/replay with deterministic `hc` fake; synthetic sentinels
  in source/input/prompt/result/transport env; verifies default output, wait/status/watch/ls,
  error paths, daemon metadata/token/policy/marker/ledger absence, private SQLite presence,
  0700/0600 modes, no leftover helper temp dirs, spawn env allowlist strips secrets and argv has
  no token; forbidden import, ambient API, runaway evaluation, malformed/oversized/invalid IPC
  frames, cancellation aborting a confirmed live looping helper before its first effect with a
  cancellation-specific failure and verified helper exit; real submissions of an over-limit nested
  input (`json_too_large`) and an oversized worker result (`invalid_output`) refused without
  unintended effects while a concurrent unrelated control run completes on the same owner; and
  daemon cancellation of a live looping evaluation through the CLI with confirmed helper exit.
  Owner startup preserves fabricated staging-name matches, pattern-named sockets and unrelated
  files; foreign database refusal preserves matching files, metadata and sockets with a fresh
  identity check under lock. A transient native-monitor directory removal failure retains the
  path for exit retry.
- **Pre-change admission compatibility** (`packages/core/test/e2e/v2/history.test.ts`): a sanitized
  frozen pre-change artifact/history fixture (not raw SQLite) is validated and re-admitted on the
  current Node runtime label; across reopen it replays the frozen artifact without recompilation or
  relaunching the settled operation and completes after the pending gate decision.
- **Process-free privacy/bounds/retention/defensive matrix**
  (`packages/core/test/v2/privacy.test.ts`): hc-only public policy and target validation with
  explicit internal test seam; sentinel privacy/public projections/error paths/private storage
  modes; every limit ceiling/narrowing and byte/schema/event/result/replay/time boundary with
  failure reserve; long-lived replay after event expiry; retention across reopen; forged
  role/target/attempt, wrong invocation identity, revoked grants, stale cursors/frames, budget
  race boundaries, and cancellation aborting the captured invocation signal with a valid late
  reply rejected without post-fence settlement or dispatch.

Regression commands: `npm test && npm run typecheck`,
`npx vitest run --project core packages/core/test/v2/privacy.test.ts`, and
`npx vitest run --config vitest.e2e.config.ts packages/core/test/e2e/v2/security.test.ts
packages/core/test/e2e/v2/recovery.test.ts`; plus existing v2 suites (`policy`, `admission`,
`hc`, `worker`, `parallel`, `waits`, `journey`, `vertical`, `validator`, `history`).

## 6. Remaining risks and honest limits

- **Sampled RSS monitor is not a hard cap.** Peaks can overshoot 256 MiB between samples (~300–435
  MiB measured on tested hosts) and detection latency is not bounded; unavailable/incomplete
  accounting fails closed. No microVM/added privilege is used.
- **Trusted workflow source has operator authority; there is no OS sandbox.** Workflow source is
  trusted like `hc` workers; never run untrusted workflows. `node:vm` is used for deterministic
  replay, not as a security boundary. Supervised helper separation, minimal environment (no RPC
  token), bounded frames, CPU/wall/heap and sampled RSS limits, termination and fail-closed
  monitoring are resource/robustness controls, not host confinement; there is no optional sandbox
  mode or silent fallback. The shipped `assets/v2/native.c` addon is built at runtime with the host
  C compiler and Node-API headers in an unprivileged temp path and unlinked after load; missing
  assets, compiler/headers or accounting fail closed.
- **Approved commands have operator authority.** `ctx.exec` runs operator-approved programs
  directly without a shell in the authorized call cwd (or run project root) and outside any sandbox; the workflow cannot choose the program yet the
  approved program can modify the checkout or host accessible to the daemon user. `read-only` is a
  scheduling declaration only, never enforcement. Only list trusted `argv` entries in `commands`.
- **`hc` workers have operator authority.** `read-only` and candidate `shared-checkout` are
  trusted-worker intent; `hc` has no enforced read-only sandbox and no worktree isolation
  (`enforcesReadOnly: false`, `enforcesWorktreeIsolation: false`; `isolated-worktree` refused).
  Readers, tests, generators and formatters are not confined either. The shared grant applies to
  all authorized roles/roots in the home; successful edit does not prove any enforcement property.
  Only run trusted programs/templates on hosts where that authority is acceptable.
- **No exactly-once remote execution.** Adoption is label-verified unique; ambiguous/unreadable
  scans suspend `launch_uncertain` and record unresolved workers. Cleanup is best effort after
  durable settlement; unresolved remote terminals must be reconciled by the operator. Local
  `ctx.exec` commands have the same limit: a daemon crash/stop while a command may have started
  suspends instead of relaunching, and a detached command may continue writing until the operator
  stops it; only its bounded output tail is retained, not full output.
- **Private data remains readable to the operator and copies.** `0600` files and SQLite are not
  encryption at rest; OS accounts, root/admin, backups, snapshots, memory/core dumps and swap can
  expose private replay data. Ordinary deletion is not secure erasure.
- **Retention has no automatic cleanup.** Storage grows until operator offline deletion (or a
  future approved maintenance design); receipts are retained for the run lifetime by design.
- **Stale staging files are preserved, not scavenged.** Only transient files removed by their
  owning process on that process's own paths are cleaned automatically; a crashed owner's
  `daemon.token.argos-tmp-*`/`daemon.json.argos-tmp-*` files or `d.<hex>` sockets remain until the
  explicit offline deletion procedure, because filename patterns and failed connects do not prove
  provenance. Orphan worker worktrees and external hc state are outside v2 home cleanup; backups
  and filesystem limitations apply as described. A cancelled run's prompt file/terminal state may
  remain until operator cleanup.
- **Event stream is an operator view, not audit/transcript.** It is bounded and erased on
  retention pressure; complete audit-grade history remains in private replay documents, and a
  slow watch peer is detached rather than blocking commits.
- **Dependency floor and platform support.** macOS and Linux only (Windows refused); Node
  `>=22.19.0`; the native monitor addon builds at runtime from shipped `native.c` plus Node-API
  headers. Hosts without a C compiler/headers, pinned helper/compiler assets, launcher tools or
  required accounting fail closed.
