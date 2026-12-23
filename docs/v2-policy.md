# Argos v2 operator policy contract (`<v2-home>/policy.json`)

2026-12-23 · Phase 4 feasibility contract · **proposed apart from the approved defaults and operator decision B: approved execution uses the sampled 256 MiB workload-tree RSS monitor (not a hard cap; transient overshoot possible, no guaranteed polling latency); explicit hard-only requirements are refused**

This document specifies the operator-owned configuration that authorizes projects, roles and
executors for Argos v2. Phase 4 proves the validation and reload/revocation semantics with the
probe implementation in `packages/core/test/e2e/v2/probes/limits.ts` and
`packages/core/test/e2e/v2/limits-probe.test.ts`. No production policy loader, CLI or daemon is
implemented by Phase 4, and no policy is read from v1 state. Round 1 updated the probe evidence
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
- **Strict versioned JSON:** the top-level object has exactly the six keys below; unknown or missing
  keys fail `policy_invalid`. `version` is the integer `1`.

```json
{
  "version": 1,
  "allowedProjectRoots": ["/abs/real/project-root"],
  "roles": {
    "planner": { "executor": "hc", "target": "hc/claude-opus-high" },
    "reviewer": { "executor": "paseo", "target": "paseo/anthropic/claude" }
  },
  "workers": { "trust": "trusted", "write": "read-only" },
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

All `limits` keys are required; the values shown are the proposed Phase 4 ceilings (see
`docs/v2-feasibility.md` for measurements, units and the terminal failure reserve). Only the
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
- There is no implicit cwd, repository or home-process default.

### `roles` → executor and target

- Object with 1–64 role names matching `^[a-z][a-z0-9_-]{0,63}$`; each value is a strict
  `{ "executor", "target" }` pair.
- `executor` is one of `hc`, `paseo`, `rex`. `target` is a canonical executor-prefixed target
  (`hc/<template>`, `paseo/<provider>/<model>`, `rex/<agent>`), at most 200 characters from
  `[A-Za-z0-9][A-Za-z0-9._/-]*`; a mismatch between executor and target prefix is `policy_invalid`.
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
- `write` is `read-only` or `isolated-worktree`; `shared` (or any other value) is rejected
  `write_mode_unsupported`. `isolated-worktree` separates checkouts for trusted workers; it is not a
  security sandbox and never turns an untrusted worker into a safe one. Shared writable checkouts
  must be serialized or refused by later phases, not authorized by policy alone.

### `approvals`: voluntary gates only

- `mode` is **`voluntary` only**. `mandatory`/`required` is rejected
  `mandatory_approval_unsupported`.
- A shared local account and bearer token cannot prove human identity: the author or a worker using
  the same token can decide a gate. A voluntary SDK gate is workflow logic, not a security control;
  mandatory human approval requires separately controlled approval credentials (future work) or is
  refused. Policy never grants the author or worker an approval capability.

### `limits`: finite limits and narrowing

- Every key in `limits` is required and must be a finite positive integer; missing keys, JSON
  strings/null, `NaN`/`Infinity` (which JSON cannot carry as numbers) and non-integers are
  `policy_invalid`.
- Values above the approved/proposed ceiling are `limit_exceeds_ceiling`; the operator can reduce
  limits, never increase them above the ceiling. There is no "unlimited" sentinel.
- Program options may narrow the effective limits only; a request above the policy limit fails
  `limit_broadening`, and an unknown limit key is `policy_invalid`.
- Counted bytes/queues are bounded explicitly and oversized replay values are rejected, never
  truncated. `maxReplayBytesPerRun` includes `TERMINAL_FAILURE_RESERVE_BYTES = 4096` (and the event
  queue reserves one of its `queuedEvents` slots) so a terminal failure can always be recorded at
  capacity. The reserve is not a grant for extra history.
- Dollar caps are not enforceable unless an adapter reports usage; a required unsupported cost cap
  is refused rather than estimated (later phases). Usage/cost is absent for `hc`/`rex` steps.
- `runDeadlineMs` is an absolute run deadline including gates and waits; waits never reset or extend
  it. `attemptMs` bounds each attempt; `compileMs`, `evalCpuMs`, `evalWallMs`, `helperMemoryBytes`
  bound the isolated helper. `maxWorkersPerHome` is shared by every run on the daemon.
- **`helperMemoryBytes` is the operator-approved sampled total workload-tree RSS threshold (decision
  B), not heap and not a hard cap.** The approved contract monitors the helper/evaluator and its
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
- **`evalCpuMs` is OS-enforced for each evaluation.** The launcher installs an OS CPU limit before
  the helper executes; observed semantics differ by OS: on macOS the eval launcher uses `/bin/sh`
  `ulimit -t 2` and a CPU-bound evaluation terminated at ~2.0 s by `SIGXCPU`; on Linux the Python
  seccomp wrapper sets `RLIMIT_CPU` to 2 s soft / 3 s hard and the bash `unshare` parent reported
  shell exit 152 (`128 + SIGXCPU`) at ~2.0 s, while the standalone primitive with soft = hard = 2 s
  saw `SIGKILL` (9) at ~2.0 s (macOS primitive saw `SIGXCPU`/24 at ~2.0 s). The independent **5 s
  whole-eval parent watchdog** (`EVAL_PARENT_WATCHDOG_MS`) bounds the entire evaluation from spawn
  to close even when a test passes a larger override; the helper's 5 s VM timeout is an additional
  inner control. The Phase 1 helper busy-polls while an async workflow is pending, so a
  normally-enforced async-stall evaluation hits the 2 s CPU limit first (~4.4 s wall on macOS,
  ~2.4 s wall on Linux), before the 5 s parent watchdog; the probe no longer relies on a CPU-disabled
  control to claim a wall result. The honest caveats are recorded in `docs/v2-feasibility.md`.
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

## Stable refusal codes (probe contract)

| Code | When |
|---|---|
| `policy_missing` | no `<v2-home>/policy.json` |
| `policy_invalid` | malformed JSON, wrong version, unknown/missing key, bad roots/role/target/limits, symlink file |
| `policy_not_owned` / `policy_permissions` | wrong file owner / group-other access on policy file |
| `policy_too_large` | policy file exceeds `64 KiB` |
| `home_invalid` / `home_not_owned` / `home_permissions` | bad v2 home path/owner/mode |
| `project_not_allowed` | real cwd not equal to/inside any allowed real root |
| `policy_denied` | missing role grant, or frozen grant no longer matches current policy |
| `mandatory_approval_unsupported` | policy requires mandatory human approval |
| `worker_isolation_unsupported` | policy requests untrusted/isolated workers without enforced isolation |
| `write_mode_unsupported` | policy requests a write mode outside read-only / isolated-worktree |
| `limit_exceeds_ceiling` | policy limit above the approved/proposed ceiling |
| `limit_broadening` | program options try to exceed the policy limit |
| `hard_tree_rss_cap_unsupported` | an explicit hard-only requirement (`requireHardTreeRssCap`) cannot be met because no proven unprivileged kernel hard aggregate-RSS mechanism exists; refused before any launch, no sampling substitute |
| `resource_monitor_unavailable` | workload-tree RSS accounting unavailable before launch (refused with zero launches) or incomplete/missing/zero-process accounting while active (aborts the tree) |
| `memory_limit_exceeded` | observed aggregate workload-tree RSS exceeded the sampled threshold; kills the entire workload tree |
| `invalid_request` | relative/non-directory cwd or malformed check input |

## Security and privacy notes

- The policy file contains roles, targets, roots and limits; it contains no credentials, prompts or
  run data. It is read `0600` from a `0700` home and its content is never logged by default.
- Policy loading is independent of the daemon startup cwd; only the operator-owned v2 home supplies
  authority. A project cannot grant itself a role, target, write mode, approval bypass or limit.
- Mandatory approval, untrusted workers, shared writes and unsupported cost caps are refused before
  any task, worktree or external call.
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
