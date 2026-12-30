# Argos v2 clean-start guide

2026-12-24 · Operator setup for the candidate v2 distribution (`hc` only; Paseo/Rex deferred;
no release authorized by this document).

This guide covers a clean installation beside an existing v1 Argos installation. Argos v2 never
reads, migrates, repairs, changes permissions of, deletes or reuses v1 state (`$ARGOS_HOME`,
`argos.sqlite`, `token`, `serve.pid`, worktrees, schedules, pending tasks). A v1 installation must
be drained or stopped separately if you want it idle; do not point v2 at v1 state.

**Trusted workflow source (#50, 2026-12-30).** Workflow source is trusted like `hc` workers and can
exercise the operator's authority; never run untrusted workflows. `node:vm` is used for
deterministic replay, not as a security boundary. Compilation, schema extraction and replay run in
separate supervised Node helper processes without OS sandboxing, root or AppArmor changes; minimal
environment, bounded frames, CPU/wall/heap and sampled tree RSS limits, termination and
fail-closed monitoring are retained. There is no optional sandbox mode or silent fallback.

## 1. Supported host and prerequisites

- **macOS or Linux** (Windows refused). Workflow source is trusted like `hc` workers and can
  exercise your authority; never run untrusted workflows. `node:vm` is for deterministic replay,
  not a security boundary. Unsupported hosts, missing pinned assets or unavailable accounting fail
  closed (`unsupported_platform`/`isolation_unavailable`/`resource_monitor_unavailable`); there is
  no OS sandbox, optional sandbox mode or silent fallback.
- **Node.js `>=22.19.0`** (the installed `@earendil-works/pi-durable@1.7.0` floor). Check
  `node -v`; CI verifies both `22.19.0` and the current Node CI line, and the candidate was verified
  on Node `26.12.1` as recorded in [`v2-release-evidence.md`](v2-release-evidence.md).
- **Supervision and native addon build inputs:** compilation, schema extraction and replay run in
  separate supervised Node helper processes on macOS and Linux without root, AppArmor or other
  system changes. The shipped native monitor/lock addon (`assets/v2/native.c`) is compiled at
  runtime in a private temp directory and unlinked after load, so a C compiler and Node-API headers
  must be available to the daemon user. Evaluation/schema launches also need a Node executable,
  `/bin/sh` and `/usr/bin/env` (or `/bin/env`) for the CPU-limit launcher and sanitized environment;
  compile needs the pinned compiler assets. Missing tools/assets/headers/accounting fail closed.
- **herdr-core (`hc`) 0.1.23 only** for real worker calls (`hc --version` prints `hc 0.1.23`).
  Install/select one template (a deterministic local fixture is enough for smoke checks) and make
  sure the daemon's environment reaches the intended isolated core/socket. `hc` workers run with
  your local user authority; do not treat a worktree or role name as a sandbox.

## 2. Install the candidate packages (no global install required)

From a checkout built with the v2 source, pack the three lockstep tarballs and install them into a
private disposable fixture (or `npm i -g` only after a separately approved v2 release exists):

```sh
npm ci
npm run build
npm pack -w @thaodangspace/argos-sdk -w @thaodangspace/argos-core -w @thaodangspace/argos \
  --pack-destination /tmp/argos-tarballs
mkdir -p /tmp/argos-install && npm install --prefix /tmp/argos-install \
  /tmp/argos-tarballs/thaodangspace-argos-sdk-*.tgz \
  /tmp/argos-tarballs/thaodangspace-argos-core-*.tgz \
  /tmp/argos-tarballs/thaodangspace-argos-*.tgz
/tmp/argos-install/node_modules/.bin/argos --help
```

The installed `argos` bin is executable and self-contained with its SDK/core pins; no browser UI,
manual `argos serve` process, YAML loader, schedule daemon, Paseo or Rex is involved. The CLI is an
RPC client and never opens SQLite. `argos validate` and `argos --help` are offline and create no
state.

To run beside an existing v1 install without touching it, keep v1 where it is (`~/.argos` or
`$ARGOS_HOME`). The default v2 home is the private child `~/.argos/v2`; set `ARGOS_V2_HOME` (or
`--home`) to choose another absolute private directory. v2 refuses `ARGOS_V2_HOME` equal to/inside
(except the conventional `<v1>/v2` child)/an ancestor of the v1 home, or containing v1 markers,
before opening storage.

## 3. Create the private v2 home and operator policy

The v2 state root must be a real directory owned by you with mode `0700`; existing homes are
verified, never repaired. Its policy file `<v2-home>/policy.json` must be a regular non-symlink file
mode `0600` (no group/other bits), at most 64 KiB, strict version-1 JSON with six required keys plus optional `commands` for operator-approved `ctx.exec` commands and optional `sessionTemplates` for explicitly opted-in `ctx.session` templates. It is the only
authority: workflow source, project files, inputs and request options cannot grant roots, roles,
targets, write access, approvals or limits.

Minimal working policy for one trusted project and `hc/argos-v2-smoke` target (replace the root and
role target with your real absolute project root and installed template):

```sh
V2_HOME="${ARGOS_V2_HOME:-$HOME/.argos/v2}"
mkdir -m 0700 -p "$V2_HOME"
cat > "$V2_HOME/policy.json" <<'JSON'
{
  "version": 1,
  "allowedProjectRoots": ["/abs/real/project"],
  "roles": {
    "worker": { "executor": "hc", "target": "hc/claude" }
  },
  "workers": { "trust": "trusted", "write": "read-only" },
  "approvals": { "mode": "voluntary" },
  "limits": {
    "maxOperations": 100, "maxFanout": 12, "maxConcurrentWorkersPerRun": 3,
    "maxAttemptsPerCall": 2, "runDeadlineMs": 86400000, "maxWorkersPerHome": 6,
    "maxSourceBytes": 262144, "maxJsonValueBytes": 65536, "maxFrameBytes": 1048576,
    "maxResultBytes": 65536, "maxReplayBytesPerRun": 16777216, "schemaDepth": 16,
    "schemaNodes": 256, "schemaBytes": 16384, "eventBytes": 8192, "queuedEvents": 500,
    "pendingGates": 16, "helperMemoryBytes": 268435456, "evalCpuMs": 2000,
    "evalWallMs": 5000, "compileMs": 30000, "attemptMs": 1800000
  }
}
JSON
chmod 0600 "$V2_HOME/policy.json"
```

Policy semantics (`docs/v2-policy.md`):
- `allowedProjectRoots` are real canonical directories; the caller's real `cwd` must be equal/inside
  one. Calls may also pass an optional per-call `cwd` to `ctx.agent`/`ctx.exec`; the daemon resolves
  its real path against frozen and current roots before launch (`policy_denied` when outside or an
  escaping symlink). Missing/invalid policy denies everything.
- `roles` are hc-only `{ "executor": "hc", "target": "hc/<template>" }`; role lookup is own-key;
  missing/unknown roles are `policy_denied`. Paseo/Rex/unknown executors and malformed templates are
  `policy_invalid`.
- `workers.trust` must be `"trusted"` (`worker_isolation_unsupported` otherwise); `workers.write`
  is `"read-only"`, `"shared-checkout"` (candidate) or `"isolated-worktree"`
  (`write_mode_unsupported` for any other value). The grant is the home-wide maximum for every
  authorized role/root; calls opt in separately with optional SDK `write` (omitted/read-only =
  reader). Read-only/shared-checkout are trusted-worker intent; `hc` has no enforced read-only
  sandbox (`enforcesReadOnly: false`, `enforcesWorktreeIsolation: false`) and refuses isolated
  worktrees. Tests, generators and formatters that write count as writers. Full matrix and typed
  calls: [`v2-policy.md`](v2-policy.md).
- Optional `sessionTemplates` is an array of unique canonical `hc/<template>` targets (at most 64)
  whose templates implement the session resume protocol; `ctx.session` sends to an unlisted target
  fail `session_unsupported` before launch. Each send is a separate durable operation/attempt/lease
  with no live terminal or checkout held between messages; a lost session raises a typed catchable
  `session_lost` with no automatic retry or replacement session, a failed send invalidates its
  handle requiring an explicit new handle, and ordinary prompts may not begin (after leading
  whitespace) with the reserved `ARGOS_V2_SESSION_V1 ` prefix. Full contract: [`v2-policy.md`](v2-policy.md).
- `approvals.mode` must be `"voluntary"`; mandatory human approval is refused
  (`mandatory_approval_unsupported`) because a shared account/token cannot prove identity.
- Every limit is a positive integer at/below its ceiling; you can lower them, not raise them.
  The example policy uses a 30-minute `attemptMs`; the ceiling is 8 hours. Program options and an
  optional per-call `timeoutMs` on `ctx.agent`/`ctx.exec` may only narrow (`limit_broadening`).
  A required unsupported cost cap is refused (`resource_limit_unavailable`); `hc` reports no usage/cost.
- Policy edits are re-read at every admission/dispatch; revoking a role/project denies new work
  immediately. Restore a valid policy to resume checks against the original frozen artifact.

## 3a. Writable workers on a shared checkout (candidate; operator-only pilot)

The candidate enables `shared-checkout` for `hc` with a durable canonical-Git-worktree queue,
exact exclusive owner lease/generation and recovery holds. It does not add a sandbox: readers,
tests, generators and formatters can still write with the operator's authority, and successful
edits prove no enforcement property. The grant applies to every role/root in the home. For the
first pilot use **only** a dedicated narrowly rooted private v2 home, trusted templates, no other
home against that checkout and one workflow per checkout (ownership spans one attempt including
cleanup, not an implementation-to-review phase lease). Normal permissions/settings are used: do
not inject Claude permission switches or change Herdr Core.

Complete policy fragment (replace roots/targets with trusted local examples):

```json
{
  "version": 1,
  "allowedProjectRoots": ["/abs/real/disposable-project"],
  "roles": {
    "implementer": { "executor": "hc", "target": "hc/claude" },
    "reviewer": { "executor": "hc", "target": "hc/codex" }
  },
  "workers": { "trust": "trusted", "write": "shared-checkout" },
  "approvals": { "mode": "voluntary" },
  "limits": {
    "maxOperations": 100, "maxFanout": 12, "maxConcurrentWorkersPerRun": 3,
    "maxAttemptsPerCall": 2, "runDeadlineMs": 86400000, "maxWorkersPerHome": 6,
    "maxSourceBytes": 262144, "maxJsonValueBytes": 65536, "maxFrameBytes": 1048576,
    "maxResultBytes": 65536, "maxReplayBytesPerRun": 16777216, "schemaDepth": 16,
    "schemaNodes": 256, "schemaBytes": 16384, "eventBytes": 8192, "queuedEvents": 500,
    "pendingGates": 16, "helperMemoryBytes": 268435456, "evalCpuMs": 2000,
    "evalWallMs": 5000, "compileMs": 30000, "attemptMs": 1800000
  }
}
```

```ts
const implementation = await ctx.agent({
  role: 'implementer', write: 'shared-checkout',
  // Optional: cwd: '/abs/real/project-b' (resolved and authorized per call)
  prompt: 'Implement phase 1 in the current checkout. Leave changes for review.',
  output: z.object({ files: z.array(z.string()) }),
});
const review = await ctx.agent({
  role: 'reviewer', write: 'read-only', // omit write for the same reader
  prompt: 'Review the current diff. Report issues without modifying files.',
  output: z.object({ blocked: z.boolean(), summary: z.string() }),
});
```

Decision matrix and error distinction: `read-only` policy denies writer/shared/isolated calls
`policy_denied` with zero hc launches; omitted or read-only calls remain readers under
`shared-checkout`; shared calls require both frozen and current grants `shared-checkout` (denial is
never a downgrade); isolated calls under shared/read-only grants are `policy_denied`; an isolated
policy with an `hc` read-only call hits the existing unsupported isolation refusal
`write_mode_unsupported` (capability refusal, distinct from policy denial). A revoked current
grant/role/project denies new dispatch but still permits adopting/polling/cleaning existing
workers. Legacy histories without call intent replay as readers with identical bytes/zero relaunch;
unmappable legacy live owners bar writer activation until drained/reconciled.

**Pilot order (operator only).** No automated rollout, publication or `/impl` use is authorized.
(1) Before any `/impl` use, run an opt-in Claude Code smoke in a disposable checkout with the
operator's normal permissions and record any approval prompts as harness configuration outcomes.
(2) Then run one workflow with one explicit implementation writer followed by two read-only
reviewers. A successful edit does not prove read-only enforcement.

**Status and acknowledgement.** `argos status <runId> --json` / `watch --jsonl` show resolved mode,
waiting/held reason, blocker run/attempt (none yet while queued), generation, opaque checkout ref
and both enforcement flags false, without paths/prompts/diffs/results. A possible writer launch
that stopped without a valid outcome holds the checkout and is never auto-retried. Inspect the
actual checkout, then acknowledge only the matching held owner:

```sh
argos status <runId> --json
argos checkout acknowledge --run <runId> --attempt <attemptId> --generation <n> \
  --checkout <opaque-checkout-ref> --json
```

Acknowledgement requires verified termination and exact current owner/generation/checkout ref; it
leaves the attempt failed and retry requires a new explicit decision. Wrong/stale/duplicate/
mismatched/live/unverified-stop requests fail `request_conflict` (exit 2) without mutation. Never
reset, clean, stash, commit or discard edits automatically.

**Rollback.** First set `workers.write` back to `read-only` and confirm queued writers cannot
launch and new writer requests are denied; drain/reconcile existing owners; inspect and
acknowledge any verified held checkout; verify no unresolved writer records or incompatible live
records remain before considering a daemon downgrade, otherwise keep the compatible daemon. Keep
private history and all checkout changes.

## 4. Validate and submit a workflow

```sh
V2_HOME="${ARGOS_V2_HOME:-$HOME/.argos/v2}"
argos validate packages/sdk/examples/review.ts --json
argos run packages/sdk/examples/review.ts \
  --input-json '{"goal":"Review the login flow"}' --request-id review-42 --json
argos wait <runId> --until gate-or-terminal --timeout 5m --json
argos status <runId> --json
argos watch <runId> --jsonl
```

The first work command auto-starts one detached private daemon candidate per v2 home; racing
starters join one owner under an OS lock within a 10 s readiness budget. The author can exit
immediately after `run` returns `{runId, status}`; the daemon completes independently. `validate`
never starts a daemon. Commands support `--json` except `watch --jsonl` (streaming; `--json` is a
usage error). Diagnostics go to stderr; exits are `0` success, `1` runtime/terminal failure, `2`
usage/validation, `3` daemon/auth, `4` wait timeout. `status` exits 0 for a readable failed run;
`wait` exits 1 for failed/cancelled terminals and never cancels a run on timeout.

## 5. Voluntary decisions, timers and streaming

- A workflow `ctx.gate(...)` opens a voluntary decision. List pending gates with `argos gates --json`;
  decide exactly once with `argos decide <runId> <gateId> <choice> [--comment ...] [--request-id ...]
  --json`. The first valid decision wins atomically; an identical replay returns the same receipt;
  a conflicting second decision returns `gate_already_decided`. `ctx.gate` can opt in with
  `withComment: true` to receive `{choice, comment}` (`comment: null` when omitted); comments are
  bounded at 4,000 characters (oversized refused, never truncated) and never appear in
  `status`/`watch`/events/`gates`. A decision is workflow logic, not a
  security approval; an author or worker with the same token can decide.
- `ctx.sleep(ms)` records one absolute wake instant; restart settles overdue waits at the original
  instant. The run deadline clock stops only while the run waits exclusively for gates and
  restarts with the same remaining time after the decision; sleeps, workers and commands keep the
  clock running (also beside an open gate in another branch), and sleeps never reset it. `argos
  status` shows `deadlineRemainingMs` and the stopped-clock state (`deadlinePaused`/`deadlinePausedAt`).
- `argos wait <runId> --until gate-or-terminal --timeout 5m --json` returns on a pending gate,
  suspension or terminal state; `--timeout` exits 4 without changing the run.
- `argos watch <runId> --jsonl` emits bounded committed events with monotonic per-run cursors.
  Reconnect with `watch <runId> --after <lastCursor> --jsonl`; if history expired, the daemon
  returns `cursor_expired` and you must request an explicit fresh snapshot with `--snapshot`.
  Slow readers are detached rather than blocking commits. Events and `status`/`ls` never expose
  source, inputs, prompts, schemas or results; only `wait` returns the terminal value.

## 6. Daemon lifecycle, idle shutdown and reboot

- `argos daemon status --json` and `argos daemon stop --json` are passive probes: they never spawn,
  start or create a home. `argos daemon start --json` explicitly ensures/rejoins one owner.
- The daemon stays alive while runs have active work, pending gates/timers or attached clients.
  After five minutes idle it drains and exits gracefully, checkpointing without cancelling runs.
  A client disconnect is never cancellation.
- **Auto-start is not supervision.** After a reboot or daemon crash, work resumes on the next
  connecting command or explicit `daemon start`; no timer fires while no daemon is running. There is
  no OS service installed by Argos; configure an OS service/launch mechanism yourself if you need
  unattended wake while logged out. Explicit restart: `argos daemon start --json`, then inspect with
  `argos ls --json`/`argos status <runId> --json`. A stopped daemon's unresolved remote workers may
  still be alive on the host; reconcile them before any deletion.

## 7. Credentials, private data and unresolved workers

- The per-home daemon token is a random 32-byte hex file `$V2_HOME/daemon.token` (`0600`). It is
  never on argv, in `daemon.json`, in SQLite, in logs/stderr or in workflow records; the detached
  spawn strips `ARGOS_*`, secret, proxy and credential variables and passes only an allowlisted
  environment plus `--home`. Wrong token/home/protocol or a live foreign socket is refused without
  spawning/replacing metadata.
- Source, compiled artifact, inputs, prompts, results, replay history, gate records and receipts
  live only in `$V2_HOME/argos.sqlite` (`0600` inside `0700` home). `0600` is not encryption at rest:
  OS admins, backups, snapshots, memory/core dumps and swap can expose it. Do not put executor
  credentials in workflow records; `hc` uses no Argos-stored execution credential.
- A launch that may have crossed transport is adopted only by a unique verified label match.
  Ambiguous/unreadable scans suspend `launch_uncertain` and list `unresolvedWorkers` in `status`.
  Argos never claims exactly-once or rollback. Inspect/kill/remove only owned worker terminals with
  your `hc` tooling before cleanup.

## 8. Retention, deletion and missing usage

- Complete private run data and receipts are retained for the run lifetime. There is no TTL,
  automatic deletion, v1 purge path or public delete API. `argos db purge` is v1 and never touches
  v2 storage; there is no v2 db/schedule/doctor command.
- To remove a stopped, verified v2 home, follow the exact offline procedure in
  [`v2-security.md`](v2-security.md) section 4: reconcile unresolved workers while an owner can
  answer; verify the exact real v2 home path/policy/identity; account for backups/snapshots/copies
  (deletion of live files is not secure erasure); `argos daemon stop --json`; perform fresh passive
  `daemon status --json`, process/socket/lock checks immediately before deletion; do not run any
  auto-starting command after the final stop; then remove only the verified directory. Never remove
  v1 state as part of this procedure. Stale staging files/sockets are preserved by design.
- `hc` reports no provider counters, so `usage`/cost is absent for its attempts and any required
  cost cap is refused rather than estimated. There is no multi-adapter fallback; a missing/
  incompatible adapter or runtime suspends and requires explicit `resume` after repair.

## 9. Unsupported hosts and honest limits

- Non-macOS/Linux hosts, missing pinned helper/compiler assets, launcher tools, native compiler/
  headers or unavailable/incomplete RSS accounting fail closed before compilation/execution; there
  is no optional sandbox mode or silent fallback. Workflow source is trusted like `hc` workers and
  can exercise operator authority; `node:vm` is deterministic replay, not a security boundary.
  Never run untrusted workflows; supervised helper limits are resource/robustness controls, not
  host isolation.
- The sampled 256 MiB aggregate workload-tree RSS monitor (20 ms interval, operator decision B) is
  not a hard cap; transient peaks can overshoot and detection latency is not bounded. A hard-cap
  requirement is refused `hard_tree_rss_cap_unsupported`.
- Workflow source and `hc` workers have operator authority; `read-only`, candidate
  `shared-checkout` and `isolated-worktree` are trusted-worker policy intentions, not enforced
  sandboxes. Only run trusted workflows on acceptable hosts.
- Real `hc` smoke evidence uses `npm run test:v2:hc` with `HC_BIN` provisioned privately (see
  [`v2-hc-smoke.md`](v2-hc-smoke.md)); automatic tests never touch a real hc core or user home.
