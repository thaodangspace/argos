# Architecture

Argos v2 is a durable TypeScript workflow engine for `hc` (herdr-core) workers. An author writes
one TypeScript module that imports only `@thaodangspace/argos-sdk`; the v2 CLI submits it to a
private local auto-daemon; the daemon compiles/evaluates it in a supervised helper and owns one
pi-durable SQLite history. **Approved scope 2026-12-24: `hc` is the only backend. Paseo and Rex
ports are deferred; there is no v1 YAML engine, browser UI or schedule startup in the v2 packages.**

**Trusted workflow source (#50, 2026-12-30).** Workflow source is trusted like `hc` workers and can
exercise operator authority; never run untrusted workflows. `node:vm` is used for deterministic
replay, not as a security boundary. Compile, schema extraction and replay run in separate
supervised Node helper processes without OS sandboxing, root or AppArmor changes; minimal
environment (no RPC token), bounded frames, CPU/wall/heap and sampled tree RSS limits, termination
and fail-closed monitoring, determinism restrictions and frozen-artifact/history compatibility are
retained. There is no optional sandbox mode or silent fallback.

## Processes

```
author / operator
      │  argos run|status|wait|watch|gates|decide|cancel|resume|ls|daemon
      ▼
argos CLI (RPC/offline client) ── authenticated private Unix socket ──► v2 auto-daemon
                                                                          ├─ pi-durable + SQLite (one writer)
                                                                          │    argos.sqlite (0600 in 0700 home)
                                                                          ├─ supervised compile/eval helper (trusted source)
                                                                          └─ durable worker tasks ──► hc terminals
                                                                                 (through shared src/hc transport)
```

| Process | Owns | Never does |
|---|---|---|
| `argos` CLI | argument parsing, source read/stdin, local input/duration validation, RPC calls, stdout JSON/JSONL, stderr diagnostics, detached daemon spawn in `src/v2/spawn.ts` | open SQLite, import durable/adapter runtime, create sockets itself, run workflow source, store credentials on argv |
| v2 daemon (`argos daemon __serve`) | the v2 home lock, SQLite, state transitions, authorization, budget reservations, work tasks, gates/timers, bounded event stream, private Unix socket, per-home token | let CLI or helper decide authority/transitions or open its database; start v1 commands or touch v1 state |
| supervised helper | TypeScript compilation/schema extraction and deterministic `node:vm` evaluation in a separate Node process with fixed minimal env, private work directory and bounded frames; private pipes to one invocation (`node:vm` is not a security boundary; workflow source is trusted) | hold the RPC token or database; decide run/task IDs; provide ambient filesystem/network/environment/subprocess/real clock/randomness inside the deterministic VM context |
| `hc` worker | the operator's trusted work inside one terminal | enforce read-only or worktree isolation (`enforcesReadOnly: false`, `enforcesWorktreeIsolation: false`; `read-only`/`shared-checkout` are trusted intent only); receive credentials through Argos records |

The v2 development entry is `packages/cli/dist/index.js` and is the public `argos` bin. `validate`
is offline and never creates a home or starts a daemon. `daemon status` and `daemon stop` are
passive (never spawn or create a home); `daemon start` and work commands auto-start one detached
daemon candidate on confirmed absence. Racing starters acquire one OS-released lock before opening
SQLite or replacing stale metadata; losers join the readiness handshake within 10 s. The daemon
exits after five minutes without active work or attached clients, serialized with admission. A
client disconnect is never cancellation. Auto-start is not supervision: after a reboot/crash, work
resumes on the next connecting command or explicit `daemon start`, and no timer fires while the
daemon is down.

## Packages and boundaries

| Workspace | Package | Contents |
|---|---|---|
| `packages/sdk` | `@thaodangspace/argos-sdk` | `workflow`, restricted serializable `z` subset, `ctx.agent`/`ctx.parallel`/`ctx.gate`/`ctx.sleep`/`ctx.exec`, typed errors; zero runtime dependencies and no Node/daemon imports |
| `packages/core` | `@thaodangspace/argos-core` | `src/v2/**` (contracts, home/policy/limits, durable admission/history/worker/parallel/gates/sleep, evaluator bridge/compiler/supervisor/captures, platform supervision/native/helper/lock/socket, daemon owner/server/auth/lifecycle, RPC protocol/client/summary/stream/wait, hc and local-command adapters) plus reviewed shared `src/hc/{port,client,catalog}.ts`; stripped v1 trees are absent |
| `packages/cli` | `@thaodangspace/argos` | `src/index.ts` public entry, `src/v2/**` dispatcher/connect/run/inspect/control/wait/watch/gates/validate/output/source/spawn; no v1 commands, templates or UI |

Core publishes only the package identity (`PACKAGE_NAME`) and five explicit v2 subpaths:
`./v2/contracts`, `./v2/errors`, `./v2/evaluator`, `./v2/rpc` and `./v2/daemon`. It ships
`dist` (minus `.tsbuildinfo`) and the pinned assets `assets/v2/{helper.mjs,native.c,argos-sdk.d.ts,
argos-sdk-runtime.js}`. The TypeScript 7.0.2 compiler and `@thaodangspace/argos-sdk` are exact
pinned dependencies, with the SDK/core/CLI versions lockstep and CLI -> core, core -> SDK exact pins.

Checkout coordination lives in `src/v2/durable/checkout.ts`, `src/v2/platform/checkout.ts`
(canonical Git worktree resolver/identity snapshot), `src/v2/durable/parallel.ts` (home-wide queue,
leases/owners/generation), `src/v2/durable/worker.ts` (launch-crossing recovery) and
`src/v2/adapters/access.ts` (per-call grant/capability resolution). The CLI's authenticated
`checkout acknowledge` command lives in `packages/cli/src/v2/checkout.ts`.

Import guards (`packages/core/test/v2/import-graph.test.ts`, `packages/cli/test/import-graph.test.ts`)
enforce that the CLI reaches only those core subpaths, imports no `node:sqlite`/`node:net` or
`@earendil-works/*`, and spawns only in `src/v2/spawn.ts`; core confines `node:net` to
`hc/client.ts`, `platform/socket.ts`, `daemon/server.ts`, `rpc/client.ts`, `node:child_process` to
`platform/helper.ts`, `@earendil-works/*` to `v2/durable/`, and forbids retired v1 modules and
`node:sqlite` in `src`.

## Private home, identity and storage

- Default state is `~/.argos/v2/`, overridden by `ARGOS_V2_HOME` (or CLI `--home`). The v2 home must
  be absolute, normalized, NUL-free, real directory `0700`, owned by the operator; existing homes
  are verified, never repaired. A v1 home/ancestor/non-dedicated descendant supplied as v2 home,
  a home containing v1 `token`/`serve.pid`, or an ancestor of v1 is refused `home_invalid` before
  storage is touched. Only the conventional `<v1>/.argos/v2` child sits inside the parent v1
  directory, and the parent mode is never changed.
- `argos-v2-identity.json` (`0600`) binds the home's real path, uid, device and inode via SHA-256.
  Existing `argos.sqlite`, `-wal`/`-shm` and the marker must be regular, single-link, owned, private
  and match this exact home incarnation before SQLite opens; a foreign/markerless existing database
  is refused untouched. v1 state is never opened, migrated, repaired or deleted.
- The daemon endpoint lives inside the verified v2 home: private Unix socket `daemon.sock`,
  per-home 32-byte random `daemon.token` (`0600`, never logged/on argv/in metadata/SQLite),
  diagnostic `daemon.json`, `daemon.lock`. Clients authenticate with mutual challenge/response
  proofs, fresh nonces and timing-safe comparison, verify protocol major (1) and home identity, and
  refuse wrong token/home/protocol or live foreign sockets without spawning or replacing metadata.
- Only `V2Host` (inside the daemon) opens pi-durable SQLite. Runs, history, artifacts, gate
  documents, idempotency receipts, event windows and the run index are committed transactionally;
  admission and every transition share one pi-durable commit for the authoritative effect. Complete
  replay data and receipts are retained for the run lifetime; there is no TTL, automatic deletion,
  v1 purge path or public deletion API. Only transient owner-created helper/native/staging files
  are reclaimed; stale/crashed staging files and sockets are preserved for explicit offline
  deletion (`docs/v2-security.md`).

## Admission, policy and replay

1. **Authorize and freeze:** `POST`/RPC `run.submit` carries source bytes, canonical input, request
   ID and the caller's resolved real cwd. The daemon re-reads `<v2-home>/policy.json` (version 1;
   six required keys plus optional `commands`, `0600`, <=64 KiB); `hc` is the only accepted executor
   and `hc/<template>` the only target; approved commands freeze their `argv`/`timeoutMs`/`write`/
   `allowArgs` definitions. Role and command lookup are own-key on a null-prototype map. It validates
   input JSON locally and against the validated input schema, checks source/input/schema/event limits
   and `requireCostCap`
   refusal, computes a home-scoped request digest over source digest + real project + canonical
   input + normalized options (never compiler output or policy revision), and returns an existing
   receipt only after authenticating and reauthorizing the project. Same request ID + changed payload
   is `request_conflict`.
2. **Supervised compile/schema extraction:** the helper never runs in CLI or daemon process, and
   workflow source is trusted like `hc` workers (`node:vm` is deterministic replay, not a security
   boundary; never run untrusted workflows). It resolves only the pinned SDK/compiler assets (no
   project modules/tsconfig/plugins), enforces the restricted syntax/import/schema/await/capture
   policy, fixes locale/timezone, and runs as a separate supervised Node process with fixed minimal
   environment (no RPC token), private per-run work/tool directory, bounded single-use frames,
   OS CPU (`evalCpuMs` via `/bin/sh` `ulimit -t` for evaluation), wall (`evalWallMs`) and compile
   timeouts, V8 heap limits, a sampled 256 MiB aggregate workload-tree RSS monitor behind a
   pre-execution barrier (operator decision B; not a hard cap, fail closed when accounting is
   unavailable) and fail-closed termination. No OS sandbox, namespaces/chroot/mounts/seccomp,
   root or AppArmor changes are used, and there is no optional sandbox mode or silent fallback. A C
   compiler and Node-API headers are required at runtime for the shipped `assets/v2/native.c`
   lock/RSS-monitor addon (compiled in an unprivileged private temp dir and unlinked after load).
   Validation/schema extraction cannot perform effects.
3. **Atomic commit:** one pi-durable commit writes the transactional artifact document keyed by
   canonical artifact digest, root task, run document (frozen input/options/project/versions/policy
   snapshot/role mapping/effective limits), initial event/cursor, run-index entry and request
   receipt. Re-authentication and current-policy/limit/project recheck happen inside the creation
   commit; a refusal creates zero tasks/artifacts/receipts/events/index entries. The call returns
   `{runId, status}` only after commit.
4. **Durable execution:** the root task evaluates the frozen artifact from the beginning against
   committed history. Operations are identified by run ID, branch path (`0`, `1.0`, … extended by
   owning parallel op and input index) and branch-local ordinal; kind, canonical argument digest
   (schema included), state and result/failure are recorded. A settled operation replays its stored
   value or typed failure; a pending one rejoins its task. Changed kind/digest, missing branch or
   early return with unconsumed history fails `nondeterministic_workflow` before divergent work.
   New operations commit intent + child task + reservations + projection together before external
   I/O; evaluator instances are discarded at durable waits and rebuilt from frozen bytes. A crashed
   pre-commit attempt exposes no provisional result. Policy violation, cancellation, replay mismatch
   and resource exhaustion are fatal and cannot be caught by workflow `try/catch`.
5. **Parallel, gates, sleep, lifecycle:** `ctx.parallel` freezes ordered inputs, canonical
   immutable captures and branch paths; empty input returns `[]` with no workers; concurrency is
   bounded per run/home; results return in input order; failures settle all branches then raise one
   index-ordered aggregate. Gates commit stable ID/question/choices/pending state with the
   transition; first authorized decision wins atomically and identical replay is idempotent
   (`gate_already_decided` on a conflicting winner). Opted-in `withComment` gates commit the
   bounded 4,000-character comment in the gate result object (`{choice, comment}`; `null` when
   omitted) and replay it unchanged; legacy gates keep the choice string. Comments are never
   projected by status/watch/events. Sleep records one absolute wake instant;
   overdue waits settle on recovery; the 24 h run deadline clock stops only while every pending
   operation is a gate (workers, commands and sleeps keep it running) and resumes with the same
   remaining budget after the decision, durably across restart. States are `queued`,
   `running`, `waiting`, `suspended`, `completed`, `failed`, `cancelled`; terminal is immutable.
   Suspension requires explicit `resume`, which revalidates original artifact/versions/current
   grants without recompiling edited source or resetting budgets.
6. **Cancellation and worker attempts:** cancellation commits a durable fence shared with launch
   initiation; no launch begins after it, and already-crossed launches are reconciled as unresolved
   workers, never claimed rolled back. Each attempt freezes executor/target/project/attempt and a
   stable launch identity before external I/O. `hc` adoption scans labels first, verifies unique
   identity/template/name/labels/cwd/target, and suspends `launch_uncertain` on an unreadable or
   ambiguous scan rather than blind-relaunching. A confirmed failure may consume the remaining
   attempt budget (two total attempts by default) on the same frozen target; there is no implicit
   handover to another executor. Optional per-call `timeoutMs` narrows the policy `attemptMs` for
   one call only (`limit_broadening` above policy before launch), the run deadline still wins, and
   the durable attempt keeps its original start time and frozen attempt limit across restart.
7. **Operator-approved commands:** `ctx.exec` duplicates the operation/attempt lifecycle and
   checkout queue for a built-in local command adapter: frozen/current command definitions must
   match, the optional per-call `cwd` is resolved/authorized and used as the spawn/checkout scope,
   argv is spawned without a shell or workflow-supplied program, nonzero exits settle a
   bounded `{exitCode, outputTail, outputTruncated}` result, timeouts/failed starts are typed
   operation failures with no implicit retry, and restart after a possible launch suspends
   `launch_uncertain` instead of re-running. Status/watch project command name, timing and exit code
   only.
8. **Worker sessions (`ctx.session`, issue #56):** a session handle is a local SDK factory bound to
   its workflow branch; each `send` is a separate durable `agent` operation/attempt/checkout lease
   with a fresh `hc` terminal removed after settlement (no live terminal or checkout between
   messages). The operator opts templates in through optional policy `sessionTemplates`; frozen
   and current policy are checked before dispatch (`session_unsupported` when absent). The `hc`
   adapter sends session-capable templates a private `ARGOS_V2_SESSION_V1` prompt envelope with
   the user prompt, optional resume ID and a checkout-changed notice on continuation, and parses a
   framed `{resume, output}` or `{sessionLost:true}` body. Resume IDs are bounded and private to
   history (never projected publicly). `session_lost` is a typed catchable failure with no silent
   retry or replacement; a failed send invalidates its handle and requires an explicit new handle,
   and ordinary prompts may not begin (after leading whitespace) with the reserved session
   envelope prefix. Session sends disable automatic attempt retry and retain the normal
   label-adoption/`launch_uncertain` crash
   semantics. Pre-#56 artifacts lack `features.agentSessions`.
9. **Continue from a prior run (`--continue-from`, issue #57):** admission validates that the
   source run (same home) is terminal, belongs to the same verified project/checkout, and has no
   active workers, unresolved workers or held checkout, both before compilation and inside the
   creation commit; the continuation source is part of the request digest/receipt and stored on
   the new run document. The new run keeps its own source/artifact/input/limits/policy snapshot.
   Root replay (with the isolated evaluator unchanged) lazily copies only settled successful
   prefix operations whose branch path/ordinal/kind/argument/schema digests match the source
   history; copied entries are committed as settled history with `copiedFromRunId` and no child
   task, then re-evaluated normally. At the first mismatch in a branch (including failed/pending
   source entries), that and later operations in the branch are dispatched anew; independent
   parallel branches continue copying their own prefixes. `ctx.session` agent entries are never
   copied so private resume IDs/session context stay with the source run. Copying reauthorizes
   commands against the new run's frozen policy snapshot and current policy/project/checkout,
   charges the new run's operation/attempt budgets and replay cap, and never mutates the source
   run or checkout files; the operator must ensure the checkout agrees with copied results.
   `status` projects `continueFromRunId` and per-operation `copiedFromRunId` only.
10. **Writable checkout coordination:** each agent call normalizes optional `write` intent
   (omitted/`read-only` = reader; `shared-checkout` or `isolated-worktree` carried explicitly) and
   optional `cwd`, resolves the real path against frozen + current `allowedProjectRoots` at every
   dispatch boundary, freezes the call project/checkout, and resolves write intent against frozen
   + current operator grants and adapter capabilities. The queue/lease, attempt labels/adoption,
   cleanup and inspection hold/acknowledgement use the call's resolved worktree rather than the
   run root; `cwd` is part of canonical replay arguments with legacy histories unchanged. Shared writers require both grants `shared-checkout`, a verified canonical Git
   worktree key plus exact `dev:ino` root filesystem identity (aliases/subdirectories collapse;
   distinct linked worktrees differ; non-Git writers refuse; equal path or equal exact root identity
   conflicts, so bind-mount aliases and an active worktree renamed while a worker holds cwd cannot
   start a conflicting reader/writer), and an exclusive admitted owner lease/generation checked
   again at launch. Readers use the same conflict scope and queue; active-worker accounting is
   per canonical path key (exclusion still counts every conflicting lease), so simultaneous alias
   readers increment and release exact per-path counts without phantom entries while a queued
   writer waits for all of them. Admission persists monotonic tickets before consuming worker slots or
   attempts; declared-intent reader batches (omitted or explicit `read-only`) may overlap under
   either ordinary operator grant even when the adapter does not enforce read-only, while an
   exclusive writer or inspection hold is never overlapped; old persisted exclusive reservations
   remain conservative; and a queued writer precedes late readers. Ownership is held through verified stop and cleanup
   (including restart); a possible writer launch stopped without a valid outcome suppresses
   automatic retry and holds the checkout for inspection until authenticated operator
   `checkout acknowledge` bound to the exact current owner/generation/checkout ref and verified
   termination releases only that hold; the opaque ref binds the private canonical key and exact
   root identity, and acknowledgement re-resolves both so an alias, path or inode change never
   releases it. On startup leases/queue are rebuilt from authoritative histories before accepting
   work without inferring legacy identity from the current project path: a live legacy owner
   without a versioned snapshot keeps its old path key with no inferred root identity, conflicts
   conservatively with every scope, and raises a home-wide writer barrier until all such owners
   verifiably drain; multiple legacy owners on distinct old paths may coexist safely under that
   barrier, while contradictory verified owners fail closed. Lease/attempt route bindings are
   checked before dispatch:
   non-null `attempt.routingDigest` and `lease.route` are frozen assertions that must equal each
   other and the verified current adapter route; `null` is the legitimate pre-binding state (absent
   assertion) and is bound on the attempt and lease during the launch crossing, while any
   mismatched non-null route fails `invalid_run_state` before external I/O. Legacy live owners
   without snapshots bar writer activation until drained; a conservative recovered legacy lease
   carrying an assigned root id clears only on exact path-key/generation/verified-stop match,
   preserving unrelated generations and barrier entries and waking queued successors without a
   restart; rollback revokes shared access first and preserves
   history/edits; no Git reset/clean/stash/commit occurs. A result frame or cancel reply never alone
   proves stop.

## `hc` worker adapter

`src/hc/{port,client,catalog}.ts` is the reviewed shared transport/catalog; `src/v2/adapters/hc.ts`
is the v2 worker adapter (v1 automatic handover/fallback/scalar normalization is not reused). A
target is `hc/<template>` resolved against `templates.list`. Launch derives a bounded terminal name
and `argos/v2/*` labels from the frozen attempt identity, launches `[template, renderedPrompt]` with
the run's effective cwd, and never relies on `name_taken` or a successful lookup alone. Status polls
`terminal.get`; a terminal that declares outputs is read once (`terminal.read`, ANSI/OSC stripped)
and parsed as exactly one bounded framed JSON result whose byte count/SHA-256 and frozen schema are
verified (nested JSON preserved; ambiguous/malformed/unsupported results refused, never truncated).
A step with no outputs settles on exit status. Settlement is persisted before best-effort
`kill`/`rm` cleanup; cleanup never fails a step. Lost terminals get one identity-verified handover
relaunch on the same frozen target, then `agent_missing`; unresolved cleanup is reported separately.
`usage`/cost is absent because `hc` reports no counters, and a required cost cap is refused
`resource_limit_unavailable`. The candidate capabilities advertise `accessModes:
["read-only","shared-checkout"]` with both enforcement flags false, still refusing
`isolated-worktree`; shared writer launches require the exact admitted exclusive checkout
lease/generation and matching owner before crossing. The existing trusted template, project cwd,
permissions and protocol are unchanged (no Claude permission switches).

## Authorization, privacy and limits

Operator policy (`docs/v2-policy.md`) is the only authority: allowed real project roots, hc-only
roles, trusted workers with a home-wide maximum `workers.write` of `read-only`,
`shared-checkout` (candidate) or `isolated-worktree`, per-call opt-in `write` intent, voluntary-only
approvals, and finite limits at/below ceilings. Project files, workflow source, inputs, options and request fields cannot grant
authority. Every admission and dispatch boundary re-reads the current policy; removing a role,
changing its target or revoking a project root denies new dispatch even for an already-frozen run,
and a later grant never widens that run. Effective limits are the per-key minimum of frozen and
current values; request options may only narrow. Enforced ceilings include source 256 KiB, JSON
value 64 KiB, IPC/RPC frame 1 MiB, result 64 KiB, replay 16 MiB/run, schema depth/nodes/bytes,
event 8 KiB/500 queued (terminal reserve reserved before dispatch), 100 operations, 12 fan-out,
3 concurrent workers/run, 6/home, 2 attempts/call, 16 pending gates, 8 h/attempt ceiling
(30 min documented example; per-call `timeoutMs` narrows only), 24 h run deadline, 2 s CPU/5 s eval
wall/30 s compile, and sampled 256 MiB workload-tree RSS. Oversized values are rejected, never
truncated.

Workflow source is trusted like `hc` workers and can exercise operator authority; `node:vm` is for
deterministic replay, not a security boundary, and supervised helper limits are resource/robustness
controls rather than host confinement. Never run untrusted workflows; there is no optional sandbox
mode or silent fallback. Retained import checks, `Math.random` rejection and `Date`/`Intl`/
`performance` VM restrictions remain deterministic-replay controls, not an isolation claim.

Private data (source, compiled artifact, input schema/input/options, prompts, results, history,
failed-attempt details, receipts, gate records and comments) remains in the private SQLite store;
public `status`/`ls`/watch/errors project only bounded realized operations, attempts, targets,
timing, gate ids/choices/decisions metadata, counters and stable failure codes, never comment text. The explicit terminal `run.wait` result is the
one authorized value response. Sentinels placed in source/input/prompt/result/transport unset do
not appear in default diagnostics, metadata, token, policy or fake ledgers. `hc` workers have
operator authority; read-only and shared-checkout are trusted-worker intent, not an enforced
sandbox (`enforcesReadOnly: false`, `enforcesWorktreeIsolation: false`); readers, tests, generators
and formatters that write are not confined. No exactly-once remote guarantee is claimed. See `docs/v2-security.md` for retention, explicit offline deletion,
RSS caveats and remaining risks.

## CLI, observability and distribution

Commands: `validate`, `run`, `ls`, `status`, `cancel`, `resume`, `wait`, `watch`, `gates`,
`decide`, `checkout acknowledge`, `daemon start|status|stop` (full table in `docs/v2-cli.md`). JSON goes to stdout,
diagnostics to stderr; `watch --jsonl` emits committed events with monotonic per-run cursors,
explicit snapshots and reconnect-by-cursor or `cursor_expired`; slow readers are detached. The CLI
never opens SQLite, and the daemon never bundles v1 UI/YAML/schedule/Paseo/Rex code.

The distribution is SDK, core, CLI local tarballs (and same package order on a separately
authorized release). `scripts/check-version.mjs --require-v2-release` refuses any release version
below stable 2.0.0 or prerelease; manifests and internal pins stay lockstep; package smoke packs,
installs one fixture, checks exact file allowlists/assets/executable bin/SDK typecheck and runs the
installed CLI. Phase 19 adds `test:v2:release` (installed tarballs, default/custom/refused homes,
20 cold clients across cold starts, and coexistence beside a disposable fake v1 sentinel home) and
one Ubuntu CI job on Node `22.19.0`. macOS release evidence must be collected separately. `scripts/release-resolve.mjs`
resolves present/absent/partial/repair/dry-run and delayed published-version reads offline with
stub commands; only an explicit npm not-found counts as absent, and no test publishes. Release
evidence is recorded in `docs/v2-release-evidence.md`; publishing remains subject to version,
provenance and human-approval guards and separate authorization.
