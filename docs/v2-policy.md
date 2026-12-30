# Argos v2 operator policy contract (`<v2-home>/policy.json`)

2026-12-24 · Phase 4 feasibility contract plus Phase 7 production home/policy/admission and Phase 17 hc-only/retention hardening; 2026-12-25 writable-workers candidate (`shared-checkout`) contract; 2026-12-30 operator-approved `commands` (`ctx.exec`) contract · **proposed apart from the approved defaults and operator decision B: approved execution uses the sampled 256 MiB workload-tree RSS monitor (not a hard cap; transient overshoot possible, no guaranteed polling latency); explicit hard-only requirements are refused**. **Scope change 2026-12-24:** `hc` is the only v2 backend; public operator policy accepts only `hc` and `hc/<template>` targets, while Paseo/Rex ports are deferred. The generic internal adapter registry and an explicit test-only executor seam remain for deterministic test doubles and mixed-access safety coverage only; they cannot be activated through `policy.json`, the CLI or the daemon.

**Trusted workflow source (#50, 2026-12-30).** Workflow source is trusted like `hc` workers and can
exercise the operator's authority; never run untrusted workflows. `node:vm` is used for
deterministic replay, not as a security boundary. Compile, schema and replay run in separate
supervised Node helper processes without OS sandboxing, root or AppArmor changes; minimal
environment (no RPC token), bounded frames, CPU/wall/heap and sampled tree RSS limits, termination
and fail-closed monitoring, determinism restrictions and frozen-artifact/history compatibility are
retained. There is no optional sandbox mode or silent fallback. Policy, limits, admission and
worker-authorization semantics are unchanged.

This document specifies the operator-owned configuration that authorizes projects, roles and
executors for Argos v2. Phase 4 proves the validation and reload/revocation semantics with the
probe implementation in `packages/core/test/e2e/v2/probes/limits.ts` and
`packages/core/test/e2e/v2/limits-probe.test.ts`. Phase 7 now implements the production home
namespace, strict policy/limits loader and atomic authorization/admission host described in the
**Phase 7 production implementation** section below; it exposes no CLI, RPC, daemon or executor
handler yet, and no policy or other state is read from v1 state. The Phase 4 probe remains the
recorded feasibility evidence, and its round-by-round history is retained: Round 1 updated the probe evidence
only: ownership locking is a native addon held in the owner process (no Python helper),
`helperMemoryBytes` was sampled as total RSS across the workload tree (helper plus compiler
child), `evalCpuMs` is installed as an OS `RLIMIT_CPU` around evaluation, and the 30 s compiler
timeout is expired by a real synthetic fixture. Round 2 (pre-lock review) fixed the probe evidence
only: the workload tree monitor refuses incomplete or unavailable accounting, distinguishes a
verified exit from a missing observation, and fails closed on zero-process snapshots; role grants
use own-key lookups so inherited `Object.prototype` names such as `constructor` are denied; client
readiness uses one monotonic absolute 10 s deadline across connect, response and retries and
refuses symlinked home tokens; evaluation has an independent 5 s whole-eval parent watchdog and the
async-stall case is tested under normal CPU enforcement; the automated hc probe evidence remains
explicitly metadata-hello-only (automated worker output is unverified; a separate manual bounded
`terminal.read` check on an isolated core is recorded in `docs/v2-feasibility.md` and below) with
`ARGOS_V2_REQUIRE_HC=1` as the required positive mode.

Round 3 (operator decision A, **historical and superseded**): the operator initially chose a
**hard 256 MiB total RSS ceiling across the entire workload tree** (compiler/evaluator plus
descendants), with no sampling substitute and refusal before launch when unavailable. Safe bounded
unprivileged observations on macOS 27.0.1 arm64 and Ubuntu 24.04.5 aarch64 (Orb `argos-v2`) found
no proven unprivileged hard aggregate-RSS mechanism on either platform (see
`docs/v2-feasibility.md` round 3), so that round recorded **NO-GO** with approved-policy preflight
and launch refusing `hard_tree_rss_cap_unsupported` before executing any compiler or evaluator.
That NO-GO is retained in the feasibility record as historical evidence, not the current decision.

Round 4 (operator decision B, current): the operator superseded A and approved a **sampled 256 MiB
total-RSS monitor across the compiler/evaluator and every descendant**, instead of a hard cap.
Sampling is not a hard OS cap: transient overshoot above the threshold is possible and the probe
does not promise a polling interval. Approved admission (`admitApprovedExecution`) validates the
operator policy first, then requires the native tree sampler to build/load and sample a live
process tree before launch; if accounting is unavailable it refuses with
`resource_monitor_unavailable` and **zero launches**. Admitted compile/eval runs always execute
under the policy-forced monitor (threshold `helperMemoryBytes`, configured probe interval 20 ms,
OS 2 CPU s / 5 wall s eval and 30 s compilation controls); there is no unmonitored fallback and
ordinary caller options cannot weaken the threshold, interval, CPU/wall or monitor selection.
Observed aggregate excess kills the entire workload tree (`memory_limit_exceeded`), and incomplete,
missing or zero-process accounting while active aborts the tree (`resource_monitor_unavailable`).
An explicit hard-only requirement (`requireHardTreeRssCap`) is still refused before launch with
`hard_tree_rss_cap_unsupported`. Phase 4 revised evidence passes on both tested hosts; no hard cap
is claimed, no approval is invented here and the limits below remain proposals except the five
approved defaults and the operator-approved decision-B sampled monitoring policy.

## Location, ownership and authority

- **One operator-owned file:** `<v2-home>/policy.json`, where `<v2-home>` is `ARGOS_V2_HOME` or the
  default `~/.argos/v2/`. The loader takes only the v2 home path; it never accepts a project path,
  submission field, environment variable or workflow value as authority.
- **Private home:** the home must be an absolute NUL-free real directory (not a symlink), owned by
  the current effective uid and with no group/other permission bits (`0700`). Violations fail closed
  (`home_invalid`, `home_not_owned`, `home_permissions`).
- **Private policy file:** the file must be a regular file (a symlink is refused, never followed),
  owned by the current effective uid, with no group/other bits (`0600` or stricter), and at most
  `64 KiB` (`POLICY_MAX_BYTES`). Violations fail closed (`policy_missing`, `policy_invalid`,
  `policy_not_owned`, `policy_permissions`, `policy_too_large`).
- **No project authority:** files such as `<project>/policy.json`, `<project>/.argos/policy.json`,
  workflow source, input JSON and request options can never add roots, roles, targets, write access,
  approvals or limits. A missing home policy denies everything (`policy_missing`), even when a
  project-local file contains broad grants. Unknown top-level policy keys (including any
  project-authority field) are `policy_invalid`.
- **Strict versioned JSON:** the top-level object requires the six keys below plus an optional
  `commands` map; unknown keys or missing required keys fail `policy_invalid`. `version` is the
  integer `1`. Legacy six-key policies without `commands` remain valid and freeze an empty command
  map.

```json
{
  "version": 1,
  "allowedProjectRoots": ["/abs/real/project-root"],
  "roles": {
    "planner": { "executor": "hc", "target": "hc/claude-opus-high" },
    "reviewer": { "executor": "hc", "target": "hc/claude-sonnet-medium" }
  },
  "workers": { "trust": "trusted", "write": "read-only" },
  "commands": {
    "test": { "argv": ["npm", "test"], "timeoutMs": 1200000, "write": "shared-checkout" }
  },
  "approvals": { "mode": "voluntary" },
  "limits": {
    "maxOperations": 100,
    "maxFanout": 12,
    "maxConcurrentWorkersPerRun": 3,
    "maxAttemptsPerCall": 2,
    "runDeadlineMs": 86400000,
    "maxWorkersPerHome": 6,
    "maxSourceBytes": 262144,
    "maxJsonValueBytes": 65536,
    "maxFrameBytes": 1048576,
    "maxResultBytes": 65536,
    "maxReplayBytesPerRun": 16777216,
    "schemaDepth": 16,
    "schemaNodes": 256,
    "schemaBytes": 16384,
    "eventBytes": 8192,
    "queuedEvents": 500,
    "pendingGates": 16,
    "helperMemoryBytes": 268435456,
    "evalCpuMs": 2000,
    "evalWallMs": 5000,
    "compileMs": 30000,
    "attemptMs": 1800000
  }
}
```

All `limits` keys are required; the values shown form a valid example (including the documented
30-minute `attemptMs`). The policy ceiling for `attemptMs` is `28,800,000` ms (8 hours); see
`docs/v2-feasibility.md` for measurements, units and the terminal failure reserve. Only the
approved defaults `maxOperations=100`, `maxFanout=12`, `maxConcurrentWorkersPerRun=3`,
`maxAttemptsPerCall=2` and `runDeadlineMs=86400000` are already approved by the plan, plus the
operator's round 4 decision B that `helperMemoryBytes` is the sampled total-RSS threshold across
the compiler/evaluator and every descendant (not a hard cap).

## Field semantics

### `allowedProjectRoots` (real roots)

- Non-empty array (at most 64) of absolute, NUL-free paths to existing directories.
- Each entry is canonicalized with `realpath` when the policy loads; relative paths, missing paths,
  files and duplicate canonical roots are `policy_invalid`. The canonical real paths are stored in
  the frozen policy snapshot.
- A caller's absolute cwd is canonicalized with `realpath` and admitted only when it equals or is a
  descendant of one allowed root (path-component boundary, so `/a/b` does not allow `/a/b2`).
  Missing/non-directory/relative cwds are `invalid_request`; a real path outside every root
  (including a symlink inside a root pointing outside) is `project_not_allowed`.
- **Per-call `cwd`:** `ctx.agent` and `ctx.exec` accept an optional own data property `cwd` that
  must be a bounded absolute NUL-free string (at most 1024 UTF-16 code units). Malformed SDK
  options fail workflow evaluation with `policy_violation`; malformed command or replay arguments
  are `invalid_command`. Before dispatch and again before each launch the daemon resolves the real
  path with POSIX symlink semantics (including a symlink followed by `..`) and checks it against
  both the frozen snapshot's allowed roots and the current reloaded policy; an outside path or
  symlink that escapes either set is `policy_denied` before launch (frozen expansion never
  authorizes a new root, and current revocation suspends). Omitted `cwd` keeps the run project root
  and existing behavior. `cwd` is part of the canonical replay arguments; legacy histories without
  `cwd` replay unchanged. Artifacts admitted before issue #52 lack the `features.agentOptionsCwd`
  marker and keep legacy agent-options parsing: an extra `cwd` property on an options variable
  stays ignored for already settled and future calls in those runs.
- There is no implicit cwd, repository or home-process default.

### `roles` → executor and target

- Object with 1–64 role names matching `^[a-z][a-z0-9_-]{0,63}$`; each value is a strict
  `{ "executor", "target" }` pair.
- **Public operator policy is hc-only (2026-12-24 scope change).** `executor` must be exactly
  `"hc"`; `"paseo"`, `"rex"` and any other name are `policy_invalid`. `target` must be a canonical
  `hc/<template>` where `<template>` matches `^[A-Za-z0-9][A-Za-z0-9._-]*$` (no nested slash,
  dot-only or empty template), at most 200 characters total. Runtime worker target validation in
  `adapters/registry.ts` repeats the same check (and canonical executor-prefix matching) before
  any external I/O, so a forged executor/target is refused as well. Internal deterministic test
  doubles may pass an explicit in-process `allowedExecutors` seam (`policy.ts`/`host.ts`), never
  operator configuration; the production daemon always uses the hc-only default.
- A role with no grant or an unknown role is denied `policy_denied`; no project or workflow default
  can fill it in. Role resolution is an **own-key lookup** on a null-prototype map: inherited names
  such as `constructor`, `toString`, `hasOwnProperty` and `__proto__` are denied unless explicitly
  declared in `roles`. The effective `{executor, target}` is frozen per call before launch; a missing
  adapter or incompatible runtime suspends the run rather than switching silently.
- **Current policy overrides frozen grants:** at admission and again at every dispatch boundary the
  current policy is loaded and compared with the frozen role/project/target. Removing a role,
  changing its executor or target, or revoking a project root denies further dispatch with
  `policy_denied` or `project_not_allowed`; a frozen snapshot can never widen current authority. A
  later grant cannot broaden an already-frozen run.

### `workers`: trust and write mode

- `trust` is **`trusted` only**. `untrusted`/`isolated` requests are rejected
  `worker_isolation_unsupported` because this release has no enforced worker isolation: worker
  processes launched through an executor can hold the operator's local authority, and a Git worktree
  only separates checkouts. Role names and post-run checks do not restrict that authority.
- `write` is the **maximum** permitted access for every authorized role and root in that home:
  `read-only`, `shared-checkout` (candidate enabled in Phase 7) or `isolated-worktree`; any other
  value (for example `shared`) is rejected `write_mode_unsupported` when the policy is loaded (the
  stable policy code covers an unsupported writable mode; a missing `write` field is
  `policy_invalid`). `isolated-worktree` separates checkouts for trusted workers; it is not a
  security sandbox and never turns an untrusted worker into a safe one. Workflow source is trusted
  like the workers it dispatches; policy does not make untrusted workflow source safe and there is
  no optional sandbox mode.
- **Per-call opt-in:** the optional own data property `write` on `ctx.agent` options selects the
  call intent; omitted and explicit `read-only` normalize identically to the legacy reader bytes.
  An optional `cwd` may accompany `write` (or be used alone) and is resolved/authorized per call as
  described under `allowedProjectRoots`; without `cwd` the run project root is used.
  The role, prompt, model or template name cannot grant write access. A workflow that omits the
  field gets a reader even when the operator enables writers. Typed examples:

```ts
const implementation = await ctx.agent({
  role: 'implementer',
  write: 'shared-checkout',
  cwd: '/abs/real/project-b', // optional; omitted uses the run project root
  prompt: 'Implement phase 1 in the current checkout. Leave changes for review.',
  output: z.object({ files: z.array(z.string()) }),
});
const review = await ctx.agent({
  role: 'reviewer',
  write: 'read-only', // or omit write
  prompt: 'Review the current diff. Report issues without modifying files.',
  output: z.object({ blocked: z.boolean(), summary: z.string() }),
});
```

| Operator `workers.write` | Call omitted or `read-only` | Call `shared-checkout` | Call `isolated-worktree` |
|---|---|---|---|
| `read-only` | Reader | Deny (`policy_denied`, frozen/current grant) | Deny (`policy_denied`) |
| `shared-checkout` | Reader | Exclusive writer | Deny (`policy_denied`) |
| `isolated-worktree` | Preserve existing refusal for unsupported `hc` isolation | Deny (`policy_denied`) | Refuse before launch (`write_mode_unsupported`) |

- **Frozen + current grants:** resolution takes the normalized call intent, the frozen policy grant
  and the current reloaded grant. Shared requests require **both** grants `shared-checkout`; either
  `read-only` denies without downgrade. An isolation requirement never turns into ordinary access;
  an isolation grant does not authorize a shared request, and `hc` capability refusal of isolated
  mode is `write_mode_unsupported` (distinct from policy denial). Grant expansion (frozen reader,
  current shared) never elevates a run. Missing required policy fields fail validation; unknown
  intent fails validation. Legacy histories with absent call intent replay as read-only with
  unchanged artifact/receipt/history bytes; changing intent on replay diverges before dispatch.
  Current policy revocations deny new dispatch but do not stop adoption/polling/cleanup of existing
  workers.
- **Boundary of the guarantee (candidate):** `hc` advertises access modes `read-only` and
  `shared-checkout` with `enforcesReadOnly: false` and `enforcesWorktreeIsolation: false` (both
  surfaced in `status`/`watch`); it refuses `isolated-worktree`. Argos authorizes declared intent and
  schedules cooperating workers; readers are trusted, not confined, and tests, generators or
  formatters that write count as writers. The grant covers every role/root in the home, so use a
  dedicated narrowly rooted v2 home with trusted templates for pilots and never a second home on
  the same checkout. No Claude permission switches or Herdr Core changes are added; the existing
  trusted template, project cwd, permissions and protocol are used.
- **Canonical checkout, queue and ownership:** writers require a verified canonical Git worktree
  key of the call's resolved `cwd` (aliases/subdirectories collapse; distinct linked worktrees
  differ; non-Git writers refuse); readers use the same key. The durable queue, leases, adoption,
  cleanup and inspection holds use the call's cwd/worktree rather than the run root, so writers in
  distinct worktrees overlap while writers in one worktree serialize. Admission persists monotonic tickets before consuming worker slots or
  attempts; omitted and explicit `read-only` declared-intent readers may overlap under either
  ordinary `workers.write` grant even when the adapter cannot enforce read-only (both enforcement
  flags remain false), while never overlapping an active exclusive writer or inspection hold, and a
  queued writer precedes late readers. Old persisted exclusive reservations are preserved
  conservatively rather than reinterpreted as readers. A held writer launch requires an exact
  admitted exclusive owner/lease/generation match and a held reader an exact non-conflicting lease
  match; stale callbacks have no effect. Ownership lasts through
  verified stop/cleanup and restart. A possible writer launch that stopped without a valid outcome
  (timeout, invalid output, cancel or lost reply) holds the checkout for inspection, suppresses
  automatic retry, and is released only by authenticated `argos checkout acknowledge` bound to the
  run, attempt, generation, opaque checkout reference and verified termination; acknowledgement
  leaves failure intact and is not retry. Stale/mismatched/live/unverified acknowledgements fail
  `request_conflict` (validation exit 2). Never auto-reset, clean, stash, commit or discard edits.
- **Upgrade drain and rollback:** legacy live owners without versioned checkout identity that cannot
  be mapped keep their old key and raise a home-wide writer activation barrier until drained or
  reconciled; fail closed on contradictory owners. Do not enable writers or downgrade a daemon while
  unresolved live writer records remain. Rollback first revokes shared access (`workers.write:
  "read-only"`), confirms queued writers cannot launch and new writer calls fail `policy_denied`,
  drains/reconciles existing owners, inspects/acknowledges holds when termination is verified, and
  only then considers a compatible downgrade while preserving private history and checkout edits.
  The reservation covers one attempt including cleanup, not a phase-wide lease; other runs may
  intervene between calls, external terminals/other homes/shared refs/detached children are outside
  coordination.

### `commands`: operator-approved local commands (`ctx.exec`)

- Optional `commands` object (at most 64 entries). Command names match `^[a-z][a-z0-9_-]{0,63}$`
  and are looked up as own keys (inherited `Object.prototype` names are never commands). Each
  definition is a strict object with these fields:
  - `argv` (required): 1–65 bounded NUL-free strings (total at most 16 KiB). The first entry is
    the executable; the daemon spawns it directly with `shell: false`, never through a shell or
    command string. The workflow can only name a policy command and cannot supply or replace the
    program.
  - `timeoutMs` (required): finite positive integer up to `runDeadlineMs` (86,400,000 ms). The
    effective timeout is also clipped by the policy `attemptMs` and the run deadline.
  - `write` (optional, default `read-only`): `read-only`, `shared-checkout` or
    `isolated-worktree`. It is a per-command maximum intersected with frozen/current
    `workers.write` exactly like worker call intent; `shared-checkout` commands require a verified
    Git worktree and share the durable checkout queue/lease/generation with `shared-checkout`
    workers; `isolated-worktree` is refused before launch (`write_mode_unsupported`).
  - `allowArgs` (optional, default `false`): only when `true` may a workflow append up to 64
    bounded arguments to the frozen `argv`. Supplying arguments to a command without `allowArgs`
    is denied `policy_denied` before launch.
- `ctx.exec({ command, cwd? })` executes in the call's authorized resolved `cwd` (or the frozen
  project root when omitted) with no shell and with the daemon's sanitized environment minus any
  `ARGOS_*` variable. Its checkout queue scope, adoption/cleanup and inspection hold use the same
  call cwd. A nonzero exit is an ordinary settled result
  `{ exitCode, outputTail, outputTruncated }`; a timeout (`attempt_timeout`) or failed start
  (`operation_failed`) is a typed, catchable operation failure, never an automatic retry. The
  retained `outputTail` is the bounded end of combined output (at most 8 KiB, trimmed further to
  fit the frozen result cap) and is stored only in private replay history; `status`, `ls`,
  `watch` and events omit it (only `wait` returns the terminal value).
- **Frozen/current grant:** admission freezes the command map in the policy snapshot. An unknown
  frozen command or frozen policy violation is `policy_denied` before any task/attempt/launch; a
  later current-policy removal or changed `argv`/`timeoutMs`/`write`/`allowArgs` denies further
  dispatch `policy_denied` rather than widening the frozen run. Restoring the original definition
  permits a suspended run to continue without recompiling source.
- **Durability and limits:** each `ctx.exec` is one durable operation with a stable launch ID and
  attempt record; it counts against `maxOperations`, `maxAttemptsPerCall`, per-run/home active
  worker limits and `runDeadlineMs`, works inside `ctx.parallel`, and replays its stored result
  without running the command again. If the daemon stops or crashes while a command may have
  started, restart never silently relaunches it: the run suspends `launch_uncertain` (a writer
  attempt keeps its checkout ownership) and an operator resume cannot bypass the uncertainty.

### `approvals`: voluntary gates only

- `mode` is **`voluntary` only**. `mandatory`/`required` is rejected
  `mandatory_approval_unsupported`.
- A shared local account and bearer token cannot prove human identity: the author or a worker using
  the same token can decide a gate. A voluntary SDK gate is workflow logic, not a security control;
  mandatory human approval requires separately controlled approval credentials (future work) or is
  refused. Policy never grants the author or worker an approval capability.
- **Worker sessions (issue #56):** `ctx.session({role, write?, cwd?, timeoutMs?})` returns a
  branch-bound handle; each `await session.send({prompt, output, timeoutMs?})` is a separate
  durable `agent` operation, attempt and checkout lease in history with a fresh `hc` terminal
  removed before the next send. Replay returns stored results and never resends. The template
  must be explicitly opted in through optional policy `sessionTemplates`: an array of unique
  canonical `hc/<template>` targets (at most 64). The frozen admission snapshot and current
  policy are both checked at every dispatch boundary; an unlisted target is refused
  `session_unsupported` before launch (fatal if absent from the frozen snapshot, suspend if
  revoked by current policy). Session-capable templates receive
  `ARGOS_V2_SESSION_V1 <json>` with `{prompt, resume, checkoutNotice}` and return a framed JSON
  body `{"resume":"<id>","output":<schema value>}` or `{"sessionLost":true}`. Resume IDs are
  bounded to 1..512 NUL-free characters and private: they are stored only in private history
  (operation arguments and the settled entry's `sessionResumeId`) and never projected by
  `status`/`watch`/events/gates, workflow results or error messages. The checkout is not held
  between messages; continuation prompts carry the checkout-changed notice and authors must
  assume files may change. A lost session is a typed catchable `session_lost` failure
  (recoverable, but session sends disable automatic attempt retry) with no replacement session or
  silent fallback; the workflow must explicitly create a new session. A failed send (initial or
  continuation, including `session_lost`) invalidates that handle: any further `send` on it fails
  deterministically (`policy_violation`/`session_invalidated`) and requires an explicit new
  `ctx.session` handle. Ordinary (non-session) agent prompts that begin (after leading whitespace)
  with the reserved `ARGOS_V2_SESSION_V1 ` prefix are refused before launch. A crash or lost
  launch reply after a send still adopts the unique labelled terminal or suspends
  `launch_uncertain` and never duplicates the message. Artifacts admitted before #56 lack `features.agentSessions` and keep
  legacy replay; legacy agent argument digests are unchanged.
- **Continue-from policy and budgets (issue #57):** `argos run --continue-from <runId>` creates a
  new run with its own frozen source/artifact, input, limits and policy snapshot; the source run is
  immutable and must be terminal in the same verified project/checkout with no active/unresolved
  worker or held checkout (`run_active`, `project_not_allowed`, `run_unknown`). Copied settled
  operations are reauthorized against the new run's frozen snapshot and current policy (roles,
  targets, project roots, write grants, adapter capabilities, session-template rules) before
  reuse, and still consume the new run's `maxOperations`, attempt budget and replay-byte cap.
  `ctx.session` sends are never copied; failed, pending or uncertain operations are never copied.
  The continuation source is part of the canonical request digest and receipt (`request_conflict`
  on changed payload).
- **Gate comments (issue #55):** `ctx.gate` accepts optional `withComment: true` and then resolves
  with `{choice, comment}` (`comment: null` when the operator gave none); without it it returns the
  choice string. The comment is committed with the decision result and replayed identically,
  bounded to 4,000 UTF-16 code units (`GATE_COMMENT_LIMIT`); values above the limit are refused
  (`invalid_request`/`invalid_params`) before commit, never truncated. Comment text is private and
  is not projected by `status`, `watch`, events or `gates` (only the explicit `decide` receipt and
  the workflow's own result can carry it). Artifacts admitted before #55 lack
  `features.gateOptionsWithComment` and keep legacy gate option/result parsing; legacy histories
  replay unchanged.

### `limits`: finite limits and narrowing

- Every key in `limits` is required and must be a finite positive integer; missing keys, JSON
  strings/null, `NaN`/`Infinity` (which JSON cannot carry as numbers) and non-integers are
  `policy_invalid`.
- Values above the approved/proposed ceiling are `limit_exceeds_ceiling`; the operator can reduce
  limits, never increase them above the ceiling. There is no "unlimited" sentinel.
- Program options may narrow the effective limits only; a request above the policy limit fails
  `limit_broadening`, and an unknown limit key is `policy_invalid`.
- **Per-call `timeoutMs` (issue #53):** `ctx.agent` and `ctx.exec` accept an optional own data
  property `timeoutMs` (positive safe integer milliseconds). It can only narrow that call: the
  effective attempt limit is the minimum of the frozen/current policy `attemptMs`, the call
  `timeoutMs`, and (for `ctx.exec`) the policy command `timeoutMs`; the absolute run deadline still
  ends the attempt first when it comes earlier. A call value above the frozen policy `attemptMs` is
  refused `limit_broadening` before launch (never clamped); malformed SDK options fail workflow
  evaluation with `policy_violation` and malformed command/replay arguments are `invalid_command`.
  `timeoutMs` is part of canonical replay arguments; legacy histories without it replay unchanged.
  Artifacts admitted before issue #53 lack `features.agentOptionsTimeoutMs` and keep legacy option
  parsing: an extra `timeoutMs` property on an agent options variable stays ignored, while pre-#53
  `ctx.exec` keeps its strict option keys and rejects it. Each durable worker attempt freezes its
  original `startedAt` and effective `attemptMs`; after a daemon restart the attempt keeps that
  original start time and limit, while new attempts use the current tightened policy.
- Counted bytes/queues are bounded explicitly and oversized replay values are rejected, never
  truncated. `maxReplayBytesPerRun` includes `TERMINAL_FAILURE_RESERVE_BYTES = 4096` (and the event
  queue reserves one of its `queuedEvents` slots) so a terminal failure can always be recorded at
  capacity. The reserve is not a grant for extra history.
- Dollar caps are not enforceable unless an adapter reports usage; a required unsupported cost cap
  (`options.requireCostCap: true`) is refused with `resource_limit_unavailable` before any artifact
  document, task, receipt or external call rather than estimated. Usage/cost is absent for `hc`
  steps (and would be absent for the deferred adapters).
- `runDeadlineMs` bounds active run work. The deadline clock stops only while the run is waiting
  exclusively for voluntary gates (no pending agent, exec or sleep operation): it stops when the
  last non-gate operation settles and starts again at the decision that leaves no other pending
  gate or when work is otherwise admitted. The paused interval is durably recorded in history and
  added back to the absolute deadline when the clock restarts, so a stop/start of the daemon during
  the wait leaves the remaining work budget unchanged and a decision after any length of gate wait
  continues with the same remaining time. The clock keeps running while a worker, command or sleep
  is active, including when a gate is open in a different parallel branch; a pending sleep or
  worker therefore still expires at the original deadline. Sleeps and non-gate waits never reset
  the deadline. `argos status` reports the current `deadlineRemainingMs`, the effective
  `deadlineAt`, whether the clock is stopped (`deadlinePaused`) and the durable `deadlinePausedAt`
  timestamp when stopped. Terminal runs keep the projection frozen at their immutable terminal
  transition instant across any later cleanup or checkout acknowledgement. Optional per-gate
  timeouts are not part of this issue.
  `attemptMs` bounds each attempt (ceiling 8 hours; the 30-minute example above is a valid
  narrower value) and may be narrowed per call by `timeoutMs`; `compileMs`, `evalCpuMs`,
  `evalWallMs`, `helperMemoryBytes` bound the supervised helper. `maxWorkersPerHome` is shared by
  every run on the daemon.
- **`helperMemoryBytes` is the operator-approved sampled total workload-tree RSS threshold (decision
  B), not heap and not a hard cap.** The monitored helper/evaluator is a separate supervised Node
  process running trusted workflow source with operator authority (`node:vm` is deterministic
  replay, not a security boundary); the sampled monitor is a resource limit, not an OS sandbox.
  The approved contract monitors the helper/evaluator and its
  compiler/evaluator descendants as one tree with the compiled native addon (configured probe
  interval 20 ms) and kills the entire tree when an observation exceeds the 256 MiB threshold.
  Sampling is not a hard OS cap: transient overshoot above the threshold is possible (measured
  over-cap tree peaks were ~311–435 MiB on macOS and ~300–414 MiB on Orb before the kill), and the
  probe does not promise that every sample interval occurs or a bounded detection latency. Measured
  under-cap peaks stay below 256 MiB; real external-memory evaluation and a 200 MiB synthetic
  compiler child cross it while each process alone stays under it. Before launch, approved
  admission runs a monitor preflight that must build/load the sampler and sample a live process
  tree; unavailable accounting refuses `resource_monitor_unavailable` with zero launches. While the
  workload is active, the monitor refuses incomplete or missing accounting rather than treating
  observations as zero usage: Linux unreadable/malformed `/proc` workload accounting, macOS failed
  `PROC_PIDTASKINFO` for a selected tree process, a missing root while active (`root_not_found`),
  and a zero-process snapshot while the root is active all fail closed with
  `resource_monitor_unavailable` and kill the tree; a verified root exit stops sampling without a
  false failure. If the native addon cannot be built, loaded or sampled, execution fails closed.
  Historic round 3 decision A (hard 256 MiB aggregate ceiling; NO-GO because no unprivileged kernel
  hard aggregate mechanism was proven on macOS or Ubuntu Orb) is retained in
  `docs/v2-feasibility.md` as superseded history. An explicit hard-only requirement is still
  refused `hard_tree_rss_cap_unsupported` before any launch. Ordinary caller options cannot disable,
  widen or replace the policy monitor, threshold, sampling interval, CPU/wall controls or heap;
  only E2E probe `testOnly` fault-injection hooks exist in the Phase 4 probe and are not production
  policy.
- **`evalCpuMs` is OS-enforced for each evaluation.** The supervised eval/schema launcher installs
  an OS CPU limit before the helper executes with `/bin/sh -c 'ulimit -t N || exit 125; exec "$@"'`
  and a sanitized `/usr/bin/env -i LANG=C LC_ALL=C TZ=UTC` environment on both macOS and Linux; a
  CPU-bound evaluation is killed and reported as `evaluation_cpu_limit` (`SIGXCPU` or exit status
  128+24; a launcher that cannot install the limit exits 125 and fails closed as
  `resource_limit_unavailable`). The independent **5 s whole-eval parent watchdog**
  (`EVAL_PARENT_WATCHDOG_MS`) bounds the entire evaluation from spawn to close even when a test
  passes a larger override; the helper's 5 s VM timeout is an additional inner control. Earlier
  Phase 4 measurements using macOS `ulimit -t` and the former Linux seccomp/unshare wrapper remain
  historical in `docs/v2-feasibility.md`; the current supervised launcher uses the same `/bin/sh`
  `ulimit -t` path on both macOS and Linux.
- **`compileMs` expiry is empirical.** The helper's 30 s compiler timeout is exercised by a
  deterministic benign synthetic compiler fixture; it returns `compilation_timeout` at ~30 s, the
  test observes the compiler grandchild process exists before cleanup, and the launcher kills the
  whole child tree (marker process scan confirms it is gone afterwards).

### Reload, revocation and failure behavior

- Every admission and every dispatch boundary re-reads the file (no cache that survives a policy
  edit). The probe validates the current file on each `checkCurrentGrant`/load; production must do
  the same at the commit boundaries.
- **Revocation is immediate:** removing a role, changing its executor/target, removing an allowed
  project root, or changing a limit takes effect on the next check even for a run that admitted
  under the old policy. Revocation does not rewrite existing run history; it denies new dispatch.
- **Invalid configuration fails closed:** a missing file is `policy_missing`; malformed JSON, a
  symlink, an unknown/missing field, a bad target or an invalid limit is `policy_invalid` (or the
  specific code above). An invalid edit after a previous valid policy never falls back to the stale
  snapshot or cached policy. Restoring a valid policy allows later checks to proceed against the
  original frozen artifact and current grants; no new artifact is compiled implicitly.
- The run keeps the validated policy snapshot (project identity, role mapping, limits) as frozen
  provenance; current rechecks are authoritative. Policy values are not read from submitted source,
  input or project configuration.

## Stable refusal codes (probe contract and Phase 7 production)

| Code | When |
|---|---|
| `policy_missing` | no `<v2-home>/policy.json` |
| `policy_invalid` | malformed JSON, wrong version, unknown/missing key, bad roots/role/target/commands/limits, symlink file |
| `policy_not_owned` / `policy_permissions` | wrong file owner / group-other access on policy file |
| `policy_too_large` | policy file exceeds `64 KiB` |
| `home_invalid` / `home_not_owned` / `home_permissions` | bad v2 home path/owner/mode, canonical resolved v1 exclusion, missing/malformed/mismatched v2 storage identity marker, symlinked or hardlinked storage |
| `project_not_allowed` | real cwd not equal to/inside any allowed real root |
| `policy_denied` | missing role/command grant, revoked/changed frozen grant, call intent not permitted by frozen/current write grant, or workflow arguments refused by `allowArgs` |
| `mandatory_approval_unsupported` | policy requires mandatory human approval |
| `worker_isolation_unsupported` | policy requests untrusted/isolated workers without enforced isolation |
| `write_mode_unsupported` | policy requests a write mode outside read-only/shared-checkout/isolated-worktree, or an adapter capability refuses the resolved mode (for example `hc` isolation) |
| `limit_exceeds_ceiling` | policy limit above the approved/proposed ceiling |
| `limit_broadening` | program options or a per-call `timeoutMs` try to exceed the policy limit |
| `hard_tree_rss_cap_unsupported` | an explicit hard-only requirement (`requireHardTreeRssCap`) cannot be met because no proven unprivileged kernel hard aggregate-RSS mechanism exists; refused before any launch, no sampling substitute |
| `resource_monitor_unavailable` | workload-tree RSS accounting unavailable before launch (refused with zero launches) or incomplete/missing/zero-process accounting while active (aborts the tree) |
| `memory_limit_exceeded` | observed aggregate workload-tree RSS exceeded the sampled threshold; kills the entire workload tree |
| `invalid_request` | relative/non-directory cwd, invalid request id/source text, non-finite input, schema-invalid input or malformed admission options |
| `request_conflict` | same home-scoped request id already admitted with a different canonical submitted payload (source bytes, real project, input or options), or stale/duplicate/mismatched/live/unverified checkout acknowledgement (validation exit 2) |
| `resource_limit_unavailable` | a required unsupported cost cap (`options.requireCostCap: true`) cannot be enforced without usage reporting, or (probe) the OS CPU limit could not be installed |
| `source_too_large` / `json_too_large` / `artifact_too_large` / `schema_limit` | submitted source, canonical input, compiled artifact or input schema exceeds the current operator-policy byte/depth/node cap |
| `event_too_large` / `event_queue_limit` | initial admission event exceeds `eventBytes`, or `queuedEvents` leaves no slot for the event plus the terminal failure reserve |
| `lock_unavailable` | a closed admission host refuses further work |
| `run_unknown` | a dispatch recheck named an unknown run |

## Writable-workers candidate implementation (2026-12-25, Phase 7)

The candidate enables `shared-checkout` in the `hc` adapter capability set and matching durable
dispatch guards without changing the trusted template, project cwd, permissions, protocol or the
two enforcement flags (`enforcesReadOnly: false`, `enforcesWorktreeIsolation: false`). Policy
grants are home-wide maxima; the SDK optional `write` field is per-call opt-in. Canonical Git
worktree resolution, alias/nested/symlink identity, durable ticket queues, exact exclusive
lease/generation owner checks, verified-stop ownership, inspection holds, opaque checkout
references and authenticated `argos checkout acknowledge` implement the scheduling/recovery
contract; failed writer outcomes hold rather than retry and no automatic Git state mutation exists.
Unmappable legacy live owners bar writer activation until drained/reconciled; old histories replay
read-only with unchanged bytes. Evidence is in `docs/v2-release-evidence.md` and
`docs/v2-writable-workers-evidence.md`; no release/rollout is authorized by this document.

## Phase 7 production implementation (2026-12-24)

Phase 7 implements the operator home, policy and atomic admission contract without exposing a CLI,
RPC route, daemon or workflow handler. Files: `packages/core/src/v2/{home,policy,limits}.ts` and
`packages/core/src/v2/durable/{host,documents,admission,artifacts,receipts}.ts`; tests:
`packages/core/test/v2/{policy,admission}.test.ts` (process-free, deterministic artifact provider)
and `packages/core/test/e2e/v2/admission.test.ts` (real supervised compiler, temp homes).

### Private home and identity

- `ARGOS_V2_HOME`, else `~/.argos/v2/`. `openV2Home`/`verifyV2Home` validate an absolute, NUL-free,
  normalized path (no `.`/`..`/duplicate components), create only the v2 child at `0700` and never
  chmod the parent v1 directory. An existing home is verified (real directory not symlink, owner uid,
  mode `0700`) and never repaired. `home_invalid`/`home_not_owned`/`home_permissions` fail closed.
- A v1 directory supplied as the override is refused before creation or storage: both the candidate
  path and the v1 (`ARGOS_HOME` or `~/.argos`) paths are canonicalized through existing components
  (resolving platform symlinks such as macOS `/var` and rejecting dangling or non-directory
  components), then compared by resolved path. Equality, an ancestor of either, or a non-dedicated
  descendant of either is `home_invalid`; only the conventional private `<v1>/v2` child is allowed.
  A candidate home containing `token`/`serve.pid` is also `home_invalid`. No v1 database, token,
  lock, schedule or pending task is opened, migrated, repaired or deleted.
- `V2HomeIdentity` binds the canonical real path, uid, device and inode into a SHA-256 home
  identity (no secret is persisted).
- SQLite lives at `<v2-home>/argos.sqlite` beside the `0600` positive v2 storage identity marker
  `<v2-home>/argos-v2-identity.json` (`{version:1, identity:<homeIdentity>}`). Before opening an existing
  database, database/`-wal`/`-shm` and the marker are checked for regular-file shape, single link,
  ownership and marker permissions; a symlink, hardlink (`nlink > 1`) or foreign-owned file is
  refused (`home_invalid`/`home_not_owned`/`home_permissions`). An existing database or side file
  without a valid marker bound to this exact home incarnation is refused untouched (`home_invalid`) —
  including database-only v1 state with no `token` or `serve.pid`. A brand-new home writes its
  marker before SQLite creates storage. Existing side files are restricted to `0600` and verified
  after opening/committing; refusal before open never chmods or reads v1 storage.
- Every `loadV2Policy` revalidates a cached `V2HomeIdentity` with `verifyV2Home`: a replaced home
  incarnation (identity/dev/ino mismatch), symlink replacement, ownership change or permission
  change fails closed instead of trusting the cached object.

### Production policy and limits

- `loadV2Policy`/`validateV2Policy` enforce the strict version-1 object (six required keys plus optional `commands`), stable refusal
  codes, 64 KiB policy cap, `0600` (or stricter, no group/other bits) regular non-symlink
  file owned by the operator, canonicalized real roots, 1–64 own-key role grants, executor-prefixed
  targets, trusted-only workers, `read-only`/`shared-checkout`/`isolated-worktree` writes, voluntary
  approvals and every finite positive limit at or below its ceiling. Project-local policy files are
  never authority.
  Roles use a null-prototype map, so inherited names are denied unless explicitly declared.
- `recheckCurrentGrant` reloads the file on every call; revocation, target changes, missing roles or
  an invalid policy edit fail closed, and restoring a valid file resumes checks against the frozen
  run. It requires the exact frozen canonical project (never following a redirect, even into another
  allowed root) and resolves a read-only call against frozen/current write grants, returning
  `workerWriteMode`; an omitted frozen write mode defaults to the narrower `read-only`. Per-call
  resolution for every dispatch/launch boundary uses `resolveWorkerAccess` (call intent + frozen and
  current grants + adapter capabilities) and never downgrades a denial or promotes a reader.
  Canonical checkout identity, durable queue/lease/owner generation, recovery holds and explicit
  acknowledgement are specified in `docs/argos-v2.md`, `docs/architecture.md` and
  `docs/v2-security.md`. `createPolicySnapshot` freezes
  normalized roots, roles, workers, approvals and effective limits as plain JSON provenance.
- `validatePolicyLimits`, `narrowLimits` (narrow only; `limit_broadening` above a policy value),
  `tightenLimits` (dispatch rechecks take the minimum of frozen and current values) and
  `narrowCallAttemptLimit` (per-call `timeoutMs` narrows attemptMs only) bound all limit
  handling. A submitted unknown limit key is refused with a bounded generic `policy_invalid`
  diagnostic that never echoes the arbitrary key. `enforceSchemaLimits` checks the policy's schema
  depth/node/byte caps in addition to the wire-contract ceilings. `assertCostCapSupported` refuses
  `requireCostCap: true` with `resource_limit_unavailable`.

### Authentication, request digest and receipts

- `V2Host.open` requires an explicit `authenticate(request)` gate (plus optional injected storage,
  artifact provider and clock for tests). Authentication is called **before** policy loading,
  prior-receipt lookup or any durable read/write, and again at the start of the creation commit
  after the asynchronous compile; failure is `unauthorized` with no counts changed and no prior
  receipt returned.
- Each admission reloads the current policy and authorizes the real canonical cwd against its
  roots (`project_not_allowed`/`invalid_request`). Submitted options are strict
  (`limits` to narrow only, `requireCostCap` boolean); any other key, including role/root grants, is
  `invalid_request`. The submitted payload digest is computed over canonical input/options validated
  only against the absolute protocol ceilings (`V2_POLICY_LIMIT_CEILINGS`: source bytes, JSON value
  bytes, known limit keys and values at or below their contract ceilings, finite JSON), separately
  from the current policy's narrower limits.
- The home-scoped request digest is canonical JSON SHA-256 over `home` (home identity), `source`
  (SHA-256 of the exact submitted UTF-8 bytes, BOM preserved), `project` (canonical real cwd), `input`
  (canonical submitted JSON input) and `options` (canonical normalized submitted options). It excludes
  compiler output, SDK/compiler/runtime versions and the current policy snapshot.
- Receipts are keyed by `<homeIdentity>:<requestId>`, store the digest and run/task/artifact ids,
  and are retained for the run lifetime (no TTL or retirement in Phase 7). After authentication and
  current project authorization, the same canonical payload returns the original `{runId, status}`
  without recompiling or applying new-admission policy limits — even when current policy limits were
  later tightened below the submitted source/input/options — while absolute protocol caps remain
  enforced. A different digest at the same request id is `request_conflict` before artifact
  creation. The receipt document is re-read and compared again inside the creation commit.
- Current policy limits, `requireCostCap`, and source/input byte caps for a **new** admission are
  resolved separately after the prior-receipt check (`narrowLimits` above current policy is
  `limit_broadening`, bytes above current policy are `source_too_large`/`json_too_large`).

### Atomic admission commit and barrier

- A new request validates the isolated artifact (the real supervisor/helper by default; a
  deterministic provider may be injected for process-free unit tests), verifies its source matches
  the submitted bytes exactly (BOM included), validates the parsed input against the artifact's
  restricted input schema (all shape keys required, unexpected properties/array overflow refused
  with field paths only), and checks the current policy's source/compiled/schema/event limits. No
  submitted value is echoed in errors and nothing is logged.
- After the asynchronous artifact compile and before any durable write, the creation commit
  reauthenticates, reloads and revalidates the current policy, requires the same canonical project
  identity, recomputes current new-admission limits and role grants for the frozen snapshot, and
  revalidates the artifact/input/event against them. A revoked project root, invalid or missing
  policy, changed project identity or tighter restriction that denies the request creates nothing
  (zero tasks, artifacts, receipts, events or index entries), including after a deferred provider
  resumes.
- One pi-durable commit writes the transactional artifact document keyed by the canonical artifact
  digest (validated and verified if already present), the root task (`argos.v2.root`), the run
  document (frozen input/options/project/versions/policy snapshot/role mapping/limits), the initial
  event document (`run_admitted`, cursor 1), the singleton run-index entry and the request receipt.
  Any failure -- including a storage rejection after the artifact write -- rolls back the complete
  transaction; `V2Host` returns `{runId, status: "queued"}` only after the commit resolves.
- The root task has no workflow handler in Phase 7. Its `hold` phase parks on an internal durable
  signal (`argos.v2.root.hold`) and the host never calls `resume()`, so it cannot complete
  successfully, launch an executor or expose a dummy success; the pending/sleeping barrier and
  frozen documents survive reopen.
- `V2Host.recheckDispatch(runId, role)` is the pre-dispatch restriction hook: the role must exist
  in the frozen snapshot mapping (a later policy grant cannot broaden the run), the current policy
  must still allow the exact frozen canonical project root (a redirected path is refused even when
  the redirect points at another allowed project), and must keep the exact executor/target. Effective
  limits are the per-key minimum of frozen and current limits and `workerWriteMode` is the
  intersection of the frozen and current worker write mode (`read-only` if either is `read-only`,
  else `isolated-worktree`), so a policy edit never widens a frozen run. Invalid policy edits fail
  closed.

## Security and privacy notes

- Workflow source is trusted like `hc` workers and can exercise operator authority; `node:vm` is
  for deterministic replay, not a security boundary. Never run untrusted workflows. Supervised
  helper limits and policy checks bound resources and grants, not untrusted code isolation; there
  is no optional sandbox mode or silent fallback.
- The policy file contains roles, targets, roots and limits; it contains no credentials, prompts or
  run data. It is read `0600` from a `0700` home and its content is never logged by default.
- Policy loading is independent of the daemon startup cwd; only the operator-owned v2 home supplies
  authority. A project cannot grant itself a role, target, write mode, approval bypass or limit.
- Mandatory approval, untrusted workers, unsupported write modes and unsupported cost caps are
  refused before any task, worktree or external call. A candidate `shared-checkout` grant is a
  trusted-worker scheduling intent, never a sandbox: use a dedicated narrow home, and remember that
  readers, tests, generators and formatters are not confined.
- The Phase 4 probe uses only synthetic roots/targets and temp homes; no real project, executor,
  credential or v1 state is opened. Ownership uses the E2E-only native addon compiled from
  `packages/core/test/e2e/v2/probes/native.c`; no Python helper holds the lock, and the addon is not
  part of any production dependency or package graph. The client readiness handshake uses one
  monotonic absolute deadline across connect, response and retries (no floor overshoot, recheck
  before accepting a crossed response), and both owner and client refuse a symlinked home token
  (`token_invalid`, never followed or replaced). The round 4 approved-policy admission path is
  test-only: it validates the operator policy before any monitor preflight, requires available
  sampled workload-tree accounting before launch, executes under the policy-forced monitor, and
  fails closed on unavailable or incomplete accounting; ordinary caller options cannot weaken the
  threshold, interval, CPU/wall controls or monitor selection. Its zero-launch assertions use an
  independent sentinel launch primitive that would create a marker file if ever executed, plus
  synthetic compiler markers; no marker/process appears on refusal. Explicit hard-only refusal
  (`hard_tree_rss_cap_unsupported`) is retained and tested; the historical round 3 decision-A
  NO-GO remains recorded as superseded, not claimed as current. No hard cap is claimed for the
  sampled monitor.
- **Automated hc probe evidence is metadata-only and is distinct from terminal/worker output; a
  separate manual terminal smoke is recorded in `docs/v2-feasibility.md`.** The read-only hc probe
  calls only `hello`, `server.status`, `templates.list` and one 64-byte-capped raw metadata hello
  line; `metadataHello.boundedLineRejected` proves bounded parsing of a **metadata hello response
  only**. That automated probe's `workerOutput` is explicitly `{ exercised: false, bounded: null }`,
  it creates/reads no terminal, and it launches no worker or agent (`launchedWorkers: 0`).
  `clientDefaultMaxLineBytes` is the client-configured cap, not a server worker-output guarantee,
  and the metadata 64-byte proof must not be cited as worker-output boundedness. Optional mode
  reports a missing prerequisite honestly; the explicitly required positive mode
  (`ARGOS_V2_REQUIRE_HC=1`) fails when the verified branch is missing. The Linux Orb VM ran the
  required positive check against an isolated hc 0.1.23 core started for the run with the
  `HC_SESSION=argos-v2-phase4` start/stop trap (no host hc change) and the macOS host ran it against
  the existing read-only 0.1.23 core; neither launched a worker.
- **Separate manual hc terminal check (2026-12-23, outside the repo script
  `/tmp/argos-phase4-hc-smoke.sh`).** On both hosts, a fresh isolated temp HOME/XDG root with
  inherited `HC_*` cleared and a unique session/socket was verified before any terminal was
  touched; against operator-provisioned hc 0.1.23 it confirmed protocol generation 1, version
  0.1.23, fresh core identity/status (`live=0`/`finished=0`) and bounded `terminal.read` using only
  two controlled benign fixed `/bin/sh -c` print fixtures (a 3-line positive control; a 2000-line
  truncation control). Measured identical semantics on both hosts: default screen 200×120 lines;
  `lines=0` returns 120 screen lines (`complete:true` for the requested window, not full output);
  `lines=1..1000` returns `120+lines` lines (`how:"history"`) with retained history capped at 1000
  above the screen (max 1,120 lines; `lines=1001`/`100000` return the same 1,120 lines with
  `complete:false`); invalid `lines=-1`/`1.5` yield JSON-RPC `-32602` `invalid_params`, and an
  unknown terminal yields `-32000` `not_found`. Largest observed read text was 39,199 chars, below
  the production client's configured 8 MiB `DEFAULT_MAX_LINE_BYTES` (not crossed; `lines` bounds
  lines, not per-line bytes). Only the two created terminals were removed, the isolated core was
  stopped and its temp root removed on every exit path, and no external agent, uncontrolled worker,
  regular host hc config/state/session, network, privilege, or installation was touched. This does
  not prove Phase 10/11 real hc worker/agent structured-output behavior; the automated metadata-only
  evidence above (and its `workerOutput={exercised:false,bounded:null}`) is retained as distinct.


## Phase 17 production hardening (2026-12-24)

Phase 17 enforces the approved hc-only scope and completes privacy, retention, defensive
validation and recovery evidence. Files in scope: `packages/core/src/v2/{policy,limits}.ts`,
`packages/core/src/v2/adapters/registry.ts`,
`packages/core/src/v2/durable/{host,worker,artifacts,budgets,receipts}.ts`,
`packages/core/src/v2/rpc/{summary,stream}.ts`,
`packages/core/src/v2/platform/{socket,helper}.ts`,
`packages/core/src/v2/platform/supervised.ts`, `packages/core/src/v2/durable/root.ts`,
`packages/core/src/v2/daemon/owner.ts`, tests `packages/core/test/v2/privacy.test.ts`,
`packages/core/test/e2e/v2/{security,recovery}.test.ts`, and docs
`docs/{argos-v2,v2-policy,v2-security}.md`.

### hc-only operator configuration and runtime selection

- `V2_PUBLIC_POLICY_EXECUTORS = ["hc"]` and `V2_PUBLIC_WORKER_EXECUTORS = ["hc"]`.
  `validateV2Policy` and `loadV2Policy` validate every role executor against the public hc-only
  set and require a canonical `hc/<template>` target; Paseo/Rex grants, mismatched prefixes,
  nested/unsafe templates and unknown executor names fail `policy_invalid`. Frozen grants and
  `recheckCurrentGrant` reject non-hc executors (`policy_denied`) even if a hand-edited snapshot
  names them.
- Runtime `validateWorkerTarget`/`freezeWorkerAttemptIdentity`/`assertWorkerAdapterCapabilities`
  enforce the same executor-prefix/canonical-template rule before any external I/O, including at
  dispatch, worker attempt recheck, identity freeze and capability check. `adapterTargetExecutor`
  resolves only public permitted prefixes by default. Own-key registry lookup still never selects
  inherited prototype names.
- **Generic internal test seam retained:** `V2HostOptions.internalTestPolicyExecutors` (plus an
  explicit `allowedExecutors` option on the policy/registry helpers) lets deterministic in-process
  test doubles use extra executor ids for existing lifecycle/mixed-access safety coverage. The
  CLI, daemon owner, default host open and operator policy never set this seam; it is not read
  from any file or environment variable.

### Privacy, bounds and refusal behavior

- Sentinel values in source, input, prompt, result and transport configuration are absent from
  default CLI output, public `run.status`/`run.list` projections, watch events, error paths,
  daemon metadata, token file, policy file, identity marker and fake launch ledger; the complete
  private replay values remain only in the `0600` SQLite store (`0700` home). The explicit
  terminal `run.wait` result carries the terminal value by contract. Transport/credential
  environment variables outside the hc routing allowlist are stripped from the detached daemon
  spawn specification and are never persisted.
- Every adopted limit is validated at, below and above its ceiling (policy validation,
  `narrowLimits`, `tightenLimits`) and enforced at exact boundaries: `maxSourceBytes`,
  `maxJsonValueBytes`, `maxFrameBytes`, `maxResultBytes`, `maxReplayBytesPerRun`,
  `schemaDepth`/`schemaNodes`/`schemaBytes`, `eventBytes`, `queuedEvents`, `pendingGates`,
  `attemptMs`/`runDeadlineMs`, `evalCpuMs`/`evalWallMs`/`compileMs` and the sampled
  `helperMemoryBytes` monitor. `TERMINAL_FAILURE_RESERVE_BYTES` (4,096) and
  `TERMINAL_FAILURE_RESERVE_EVENTS` (1) are reserved before dispatch so a terminal failure can
  always be recorded; oversized values are rejected rather than truncated.
- Operator event retention is bounded independently (`queuedEvents` minus the terminal reserve
  for ordinary events); complete history remains authoritative so a long-lived run replays and
  completes after old events expire (`cursor_expired` requires a fresh snapshot). No automatic
  run deletion or v1 purge path exists; complete run data and receipts survive reopen.
- Defensive validation covers forged role/target/attempt fields, wrong invocation/run identities,
  revoked grants, malformed IPC frames, stale/expired event cursors and cancellation fencing.
  `argos.step` remains fenced against cancellation; the supervised replay helper now receives the
  root task's cancellation signal and kills its supervised process group on cancellation, and late
  evaluator/worker results cannot change a terminal run.
- The daemon verifies the existing v2 storage identity marker under the exclusive home lock
  before inspecting, replacing or cleaning any home entry; a refused foreign/markerless database
  leaves matching files, metadata and sockets untouched. It does not scavenge staging files or
  temporary sockets by filename pattern: only transient helper work directories and the native
  addon temp directory are removed by their owning process (a failed native removal retains the
  path for exit retry), and an owning process removes its own token/metadata staging file on its
  own failure path. Unrecognized files, symlinks, stale staging names and sockets are preserved
  for explicit offline deletion.

### Retention and explicit offline deletion

Retain complete run data (frozen artifact source/compiled bytes/input schema, run/input/options,
history including prompts/results/digests/failed attempts/unresolved workers, gate documents and
receipts, bounded events, index) and receipts for the run lifetime. No TTL, purge command, `rm`
route or automatic cleanup is added for v2 runs in this phase; deleting a stopped verified v2
home is documented in `docs/v2-security.md` and is an explicit operator action. Backups,
filesystem snapshots and copy-on-write storage may retain deleted copies outside Argos' control;
unresolved remote `hc` workers must be reconciled while an owner can still answer, before the
final stop and fresh passive owner/lock verification immediately before deletion (see
`docs/v2-security.md`). No auto-starting command runs after that final stop. v1 state is never
read, changed or deleted by v2.

### Verification record

`npx vitest run --project core packages/core/test/v2/privacy.test.ts` and
`npx vitest run --config vitest.e2e.config.ts packages/core/test/e2e/v2/security.test.ts
packages/core/test/e2e/v2/recovery.test.ts` pass on macOS 27.0.1 arm64, Node v26.12.1 (see
`docs/v2-security.md` for the evidence matrix). The §9 hc kill matrix is repeated with an
independent launch ledger: kill after intent (0 launches, then exactly 2), after remote creation
before reply (1 recorded launch adopted, exactly 2 total, no duplicate creation) and after first
settlement (stored result replayed with no relaunch, exactly 2 total). Edited source, missing
runtime, restored runtime, revoked role and unavailable executor across reopen keep the original
frozen artifact and refuse resume until prerequisites are restored; suspension never bypasses a
mismatch.


## Worker sessions (`ctx.session`) verification

`packages/core/test/v2/sessions.test.ts` covers strict `sessionTemplates` policy freezing and
revocation, session argument normalization and legacy digest preservation, in-process SDK runtime
replay (one operation per send, private resume propagation, typed catchable `session_lost` with no
replacement, handle invalidation after a failed initial send or continuity loss requiring an
explicit new handle, cross-branch `session_branch` refusal, pre-#56 artifact refusal), the `hc`
adapter prompt/result protocol (fresh terminal, resume ID parsed privately, checkout notice on
continuation, reserved session prefix refused for ordinary prompts (including leading-whitespace
forms) before launch, lost-session mapping, unique label adoption without a second launch) and
durable host sends (separate
operation/attempt/lease, cleanup between sends, no public resume/prompt projection,
`session_unsupported` before launch, no automatic retry on `session_lost`, fresh exclusive lease
per shared-checkout send). `packages/core/test/e2e/v2/sessions.test.ts` runs the real
`hc-worker.mjs` fixture through disposable local processes (session envelopes, continuation,
`sessionLost` and unchanged ordinary prompts), kills the owner after the first send settles,
restarts and continues with the private resume ID, kills and reopens after session delivery before
settlement to prove unique adoption with exactly one ledger launch, cancels an in-flight session
send with verified cleanup and no relaunch, and runs parallel branches with branch-local resume
continuity through the real isolated compiler/replay helper.

## Operator-approved commands (`ctx.exec`) verification

`packages/core/test/v2/commands.test.ts` covers strict command policy parsing/defaults/freezing
and exec envelope/result/event bounds without spawning processes. `packages/core/test/e2e/v2/commands.test.ts`
runs real isolated compilation/replay with operator-approved commands: unknown commands and
disallowed arguments fail `policy_denied` with zero launches, nonzero exits return settled results,
stdout/stderr tails are bounded/redacted from `status`/`watch`, `allowArgs` appends only allowed
arguments, timeout/failed-start failures are typed, `ctx.exec` works in `ctx.parallel` under
operation limits, writer commands serialize through the checkout queue, and daemon kill/graceful
stop restarts suspend `launch_uncertain` with exactly one command launch.
