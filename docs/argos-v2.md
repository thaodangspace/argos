# Argos v2 — programmable workflows for agents

2026-12-23 · Draft for review · Breaking release, not a description of the current CLI

**Approved scope change (2026-12-24): `hc` (herdr-core) is the only v2 backend.** Paseo and Rex
ports (plan Phases 15–16) are deferred, not completed. This release does not provision, probe,
ship or require a Paseo or Rex daemon, adapter, real call or credential. Public operator policy
accepts only `hc` roles with canonical `hc/<template>` targets, and runtime target validation
refuses any other executor; the generic adapter registry remains an internal test seam for
deterministic doubles only.

**Writable workers (candidate, Phase 7).** The operator may grant `shared-checkout` in a dedicated
narrow home; workflows opt in per call with optional SDK `write`, while omitted/read-only calls
stay readers. The candidate `hc` adapter advertises `read-only` and `shared-checkout` with both
enforcement flags false; it still refuses `isolated-worktree`. One canonical Git worktree key
coordinates cooperative workers through a durable ticket queue and exact exclusive owner lease/
generation; failed writers with possible changes hold for inspection and explicit operator
acknowledgement. Readers are trusted, not confined, and tests/generators/formatters that write
count as writers. No release, `/impl` rollout or publication is authorized by this document.

**Per-call `cwd` (issue #52).** `ctx.agent` and `ctx.exec` accept an optional absolute `cwd`.
The daemon resolves its real path and checks it against both the frozen run's allowed roots and
current `allowedProjectRoots` before each launch; an outside path or escaping symlink is refused
`policy_denied` before launch. Omitted `cwd` keeps the run project root unchanged. The durable
checkout queue keys the call's resolved Git worktree, so two writers in distinct worktrees overlap
while writers in one worktree (including aliases and subdirectories) serialize; adoption after a
lost reply, cleanup and inspection holds/acknowledgement use the call's `cwd`. `isolated-worktree`
remains refused and no worktrees are created automatically.

**Per-call `timeoutMs` (issue #53).** `ctx.agent` and `ctx.exec` accept an optional
`timeoutMs` in milliseconds that can only narrow the policy `attemptMs` for that call (the policy
ceiling is 8 hours; 30 minutes remains a valid documented example). A value above the policy is
refused `limit_broadening` before launch; the run deadline still ends the attempt first when it
comes earlier. The durable attempt keeps its original start time and effective limit across a
daemon restart, and pre-#53 artifacts lacking `features.agentOptionsTimeoutMs` ignore an extra
agent `timeoutMs` option property for legacy replay.

**Gate-only deadline pause (issue #54).** The run deadline clock stops only while the run waits
exclusively for gates and resumes at the decision with the same remaining work budget; the pause
marker is durable across daemon restart. Workers, commands and sleeps keep the clock running even
while a gate is open in another branch. `argos status` reports `deadlineRemainingMs`, the
effective `deadlineAt`, and the stopped-clock state (`deadlinePaused`/`deadlinePausedAt`).
Terminal runs freeze their deadline projection at the immutable terminal transition instant;
later cleanup or checkout acknowledgement does not move it. Optional per-gate timeouts are out of
scope for this change.

**Gate comments (issue #55).** `ctx.gate` accepts optional `withComment: true` and then resolves
with `{ choice, comment }` where `comment` is `null` when the operator gave none; without it
`ctx.gate` still returns the choice string and existing runs/histories replay unchanged. The
comment is committed with the gate result and replayed identically. Comments are bounded at 4,000
characters: a longer comment is refused with a clear error and is never truncated. Comment text is
private and never appears in `status`, `watch`, events or `gates`; only the workflow result (and
the explicit `decide` receipt) can carry it. Artifacts admitted before #55 lack
`features.gateOptionsWithComment` and keep legacy gate option/result parsing.

**Operator-approved commands (`ctx.exec`, issue #51).** The operator may declare
`commands` in `policy.json` (`argv`, `timeoutMs`, `write`, optional `allowArgs` default false).
The daemon spawns the frozen `argv` directly without a shell from the run's project root (or the
call's authorized `cwd`); the
workflow names one policy command and can only append arguments when `allowArgs` is enabled.
Unknown/revoked commands and disallowed arguments fail `policy_denied` before launch. A nonzero
exit is an ordinary settled result `{exitCode, outputTail, outputTruncated}`; timeout
(`attempt_timeout`) and failed start (`operation_failed`) are typed operation failures. Commands
replay from stored history, work in `ctx.parallel`, count against operation/attempt/worker/home
limits, and `shared-checkout` commands use the same durable checkout queue/lease/generation as
writable workers. A daemon stop/crash while a command may have started never relaunches it: the
run suspends `launch_uncertain` (writer ownership remains held). `status`/`watch` show the command
name, timing and exit code but never the output.

**Worker sessions (`ctx.session`, issue #56).** A workflow can continue an agent across messages
with a durable session handle:

```ts
const dev = ctx.session({ role: 'implementer', write: 'shared-checkout' });
let report = await dev.send({ prompt: 'Implement phase 1.', output });
report = await dev.send({ prompt: `Fix this failure: ${failure}`, output });
```

The template must be explicitly opted in through optional policy `sessionTemplates` (canonical
`hc/<template>` targets frozen at admission and rechecked against the current policy); an unlisted
template is refused `session_unsupported` before launch. Each `send` is a separate durable `agent`
operation, attempt and checkout lease in history; it launches one fresh terminal and removes it
before the next send, so no live terminal or checkout is held between messages. Replay returns the
stored result and never sends a message again. A session-capable template receives the first
message as `ARGOS_V2_SESSION_V1 <json>` with `{prompt, resume, checkoutNotice}` and returns a framed
JSON body `{"resume":"<private id>","output":<schema value>}` or `{"sessionLost":true}`. The
bounded resume ID (1..512 NUL-free characters) is private: it is stored only in private history,
never in workflow results, `status`/`watch`, events, gates or errors. Because the checkout is
released between sends, a continuation includes a notice that files may have changed; the worker
must re-read as needed. A lost session is a typed catchable `session_lost` failure with no
automatic retry, replacement session or fallback; the workflow decides whether to start a new
session. Any failed send, including a failed initial send or continuity loss such as
`session_lost`, invalidates that session handle; further sends fail deterministically and the
workflow must create an explicit new `ctx.session` handle. Ordinary (non-session) prompts may not
begin (after leading whitespace) with the reserved `ARGOS_V2_SESSION_V1 ` prefix and are refused
before launch. Session sends do not silently retry; a lost launch reply/crash adopts the unique
labelled terminal or suspends `launch_uncertain` and never sends the message twice. Session handles
are bound to their workflow
branch and are not shared across `ctx.parallel` branches. Artifacts admitted before #56 lack
`features.agentSessions` and keep legacy replay.

**Continue from an earlier run (issue #57).** A new run may opt into reusing the settled results
of an earlier immutable run in the same verified project/checkout:

```sh
argos run plan.ts --input-json '{"goal":"Review the login flow"}' \
  --continue-from <runId> --json
```

The new run keeps its own ID, submitted source/frozen artifact, input, limits, policy snapshot and
request receipt and records `continueFrom`/`continueFromRunId`; the source run is never modified.
Argos evaluates the new workflow normally against a fresh history and, per branch, copies a settled
old result only while operation position, kind and canonical arguments/schema digest are equal
(including role, prompt, schema, write intent, `cwd`, `timeoutMs` and input-derived arguments). At
the first difference, that operation and all later operations in that branch run again; independent
`ctx.parallel` branches retain their own copied prefixes. Only `settled` successful results are
copied; `failed` and `pending`/uncertain operations are not, and `ctx.session` sends are never
copied so private resume IDs and session context are not transferred between runs. Copied
operations consume the new run's own operation/attempt budgets and replay-byte cap and are
reauthorized against the new run's frozen snapshot and current operator policy, project/checkout
and limits (including adapter/capability checks) before reuse; no worker, command, gate decision or
sleep wait starts for a copied result. `--continue-from` is refused `run_active` while the source
run is non-terminal or has an active worker, unresolved worker or held checkout, `run_unknown` for a
missing source, and `project_not_allowed` when its project or verified checkout differs; admission
rechecks these conditions inside the creation commit. The continuation flag is part of the
canonical request digest, so identical `requestId` + payload replays the same new run while a
changed payload or `--continue-from` returns `request_conflict`. **Argos copies results, not
files:** the operator must ensure the checkout still agrees with copied results (Argos never
resets, cleans, stashes, commits or restores files). `status` exposes `run.continueFromRunId` and
each copied operation's `copiedFromRunId`; prompts, results and gate comments remain private.

**Retention and deletion (Phase 17).** Complete private run data (source, compiled artifact,
inputs, prompts, results, history, receipts, gate documents and events) is retained for the run
lifetime with no TTL, automatic purge or public deletion API. Only transient helper directories and
the native addon temp build directory are reclaimed automatically by their owning process (a
failed native-directory removal retains the path for exit retry); stale staging files are never
scavenged by name pattern and remain for the explicit offline deletion of a stopped, verified v2
home documented in `docs/v2-security.md`.

**Trusted workflow source (#50, 2026-12-30).** Workflow source is trusted like `hc` workers and
can exercise the operator's authority; never run untrusted workflows. `node:vm` is used for
deterministic replay, not as a security boundary. Compilation, schema extraction and replay run
in separate supervised Node helper processes without OS sandboxing, root or AppArmor changes;
minimal environment (no RPC token), private work directory, bounded frames, CPU/wall/heap and
sampled workload-tree RSS limits, termination and fail-closed monitoring are retained, as are
import checks, `Math.random` rejection and `Date`/`Intl`/`performance` VM restrictions. There is
no optional sandbox mode or silent fallback. Frozen artifacts, history, versions, budgets,
resume and worker policy are unchanged.

## 1. Product contract

An agent writes a TypeScript program, submits it with one CLI call and can then exit. Argos owns the run. The program can discover work, dispatch workers in parallel, inspect typed results and decide what to do next. A different agent or a human can inspect the same run later. No browser, manual server startup or continuously connected orchestrator is required.

**Decided:** TypeScript instead of YAML; CLI first; local auto-daemon; no web UI or TUI; no v1 compatibility requirement. The replay model, transport and initial scope below are proposed engineering decisions, subject to the release gates in §9.

**First release:** external author, durable program, agent calls, bounded fan-out, human decisions, timers, cancellation and inspection. Reuse TypeScript/Node, pi-durable, SQLite and the `hc` adapter (the only backend in scope under the 2026-12-24 decision). Do not require a new cloud service.

**Deferred:** the Paseo and Rex adapters (Phases 15–16), managed planner sessions, recursive workflows, arbitrary package imports, scripts, automatic branch integration, cron, MCP and dashboards. No v1 coordination or schedule is activated implicitly. No live mutation of a running program. No claim of exactly-once remote execution.

## 2. First user journey

An agent writes `review.ts` in a trusted project. This example is read-only by intent; actual worker access is coordinated trusted intent under the operator's worker policy (§6), not confinement. A writer opts in explicitly with `write: 'shared-checkout'` (see `docs/v2-policy.md`); the role name or prompt cannot grant write access. A call may also pass an optional authorized `cwd` to work in another allowed root or worktree.

```ts
import { workflow, z } from '@thaodangspace/argos-sdk';

export default workflow({
  input: z.object({ goal: z.string() }),
  async run(ctx, { goal }) {
    const plan = await ctx.agent({
      role: 'planner', prompt: goal,
      output: z.object({ areas: z.array(z.string()).max(12) }),
    });
    const reviews = await ctx.parallel(plan.areas, async area => {
      return ctx.agent({
        role: 'reviewer', prompt: `Review ${area} for: ${goal}`,
        output: z.object({ blocked: z.boolean(), summary: z.string() }),
      });
    }, { concurrency: 3 });
    const blockers = reviews.filter(r => r.blocked);
    if (!blockers.length) return { result: 'clear', reviews };
    const decision = await ctx.gate({
      question: 'Accept the reported risks?', choices: ['accept', 'reject'],
    });
    return { result: decision, reviews };
  },
});
```

```sh
argos validate review.ts
argos run review.ts --input-json '{"goal":"Review the login flow"}' --request-id review-42 --json
argos wait <runId> --until gate-or-terminal --timeout 5m --json
argos status <runId> --json
argos decide <runId> <gateId> accept
argos watch <runId> --jsonl
```

`run` returns `{runId, status}` after durable admission, not after completion. `run -` takes source on stdin, with the same validation, snapshot and retention as a file. No repository write is required. A planner returning zero areas launches zero reviewers. Three areas mean three independent calls, not three predetermined DAG nodes. A reviewer failure does not count as a clean review.

## 3. Ownership and persistence

```text
Author / human → CLI → authenticated local RPC → auto-daemon (one per v2 home)
                                                ├─ pi-durable + SQLite
                                                ├─ supervised workflow evaluator ↔ SDK commands
                                                └─ durable worker tasks → executor adapters
```

- The CLI resolves the caller's cwd and sends source bytes, input and request ID. It never opens SQLite. The daemon validates the project against operator configuration, not its own startup cwd. Configuration is not taken from the submitted program.
- Default state: `~/.argos/v2/`, overridable by `ARGOS_V2_HOME`. Private directory (0700), private files (0600) or equivalent ACLs. Never open, migrate, delete or reuse a v1 database, token, lock or pending task. A v1 operator must drain or stop v1 separately.
- Admission freezes source, compiled artifact, content digest, SDK/compiler/runtime versions, parsed JSON input, project identity, role-to-target mapping and policy snapshot. Artifacts must be durable before referencing them. Commit run, root task and request receipt together. Same request ID and same submitted payload returns the original run; different payload fails `request_conflict`. Retain receipts for the run lifetime.
- A role resolves to an operator-approved executor and target. Under the hc-only scope the operator policy accepts only `executor: "hc"` and canonical `hc/<template>` targets; Paseo/Rex grants are `policy_invalid` and runtime target validation refuses any non-`hc` executor or mismatched target. Freeze the effective selection per call before launch; do not silently switch on restart, and never switch the executor of an admitted call to recover from failure. A missing adapter or incompatible runtime parks the run as `suspended` with a reason. Explicit `argos resume` rechecks prerequisites and continues the same history; it cannot bypass a mismatch. Editing a source file affects future submissions only. Changing logic requires a new run; a new run may opt into reusing an old run's settled operation prefix with `--continue-from <runId>` (results only, never files; see issue #57 above).
- Artifact freeze does not freeze the filesystem, remote models or external services. A resumed worker may see changed project files. Do not promise reproducible model output.

## 4. Auto-daemon lifecycle

1. `run`, `ls`, `status`, `wait`, `watch`, `cancel`, `resume`, `gates` and `decide` discover the v2 endpoint and authenticate. `validate` is offline and executes no workflow effects. `daemon status` never starts anything; `daemon start` explicitly ensures recovery; `daemon stop` requests graceful shutdown.
2. Prefer a private Unix socket (Windows: private named pipe) and a per-home token, never a public listener. Verify protocol major and home identity. Authentication failure or incompatible protocol is an actionable error, not permission to start a competing daemon. Never pass credentials on argv.
3. On absence, spawn a detached copy of the installed CLI in internal daemon mode, with no inherited terminal streams. Acquire an OS-released exclusive home lock **before** opening SQLite or replacing stale endpoint metadata. A PID file alone is insufficient. Racing starters join the winner. Bound readiness wait (proposed 10 s); return `daemon_unavailable` on timeout. Retrying admission uses the same request ID.
4. The winner opens storage, restores tasks and timers, reconciles pending attempts and publishes readiness. A CLI disconnect never cancels work. The daemon remains alive while a run is active, including a gate or timer. Proposed idle exit: 5 minutes without active work or attached clients. Serialize idle shutdown with admission; reject new requests while draining and let clients reconnect.
5. `daemon stop` stops admission, checkpoints and closes storage, without marking runs cancelled. An interrupted remote worker may still be live. On restart reconcile before launching. **Auto-start is not supervision:** after a reboot or daemon crash, work resumes on the next connecting command or explicit start. No wake while the daemon is down. Reliable unattended cron requires an OS service or wake mechanism in a later release.

## 5. Workflow semantics and recovery

### SDK boundary

One TypeScript module with only the pinned SDK import. Pure functions, local variables, conditionals, bounded computation and `try/catch` are allowed. `ctx.agent`, `ctx.parallel`, `ctx.gate`, `ctx.sleep` and `ctx.exec` (operator-approved commands) are the primitives. No free-floating promises, arbitrary async APIs or native promise races. Reject unsupported constructs during validation where possible and fail closed at runtime. Only finite JSON values cross boundaries. Validate inputs before admission and agent outputs before the program sees them. Restrict schemas to the SDK's serializable subset. Return value becomes the terminal result.

Workflow source is trusted like `hc` workers; never run untrusted workflows. `node:vm` is used for deterministic replay, not as a security boundary. Inside the deterministic context the evaluator has no direct filesystem, network, environment, subprocess, real clock or entropy access, and import checks, `Math.random` rejection and `Date`/`Intl`/`performance` restrictions are preserved. If time or randomness becomes necessary, add journaled SDK calls. Pin evaluation semantics including locale and timezone. A compiler, lint rule or Node `vm` alone is not a sandbox.

### Durable execution

Use pi-durable for task ownership, atomic commits, child waits, checkpoints and wakeups. The workflow layer records **SDK effects**, not JavaScript stacks. Verify whether native nested-call replay can carry these semantics before adding a separate journal. There must be one authoritative history, not two independently committed schedulers.

1. Evaluate the frozen artifact from the beginning against committed history. Identify each command by run ID, nested branch path and branch-local ordinal. Record kind, canonical argument digest (including output schema), state and result or stable failure. Keep full replay data separate from bounded operator logs.
2. A matching completed operation returns its stored result; a failed operation raises the same typed failure. A pending operation rejoins its existing task. A changed kind, digest, missing historical branch or early return with unconsumed history fails `nondeterministic_workflow` before dispatching divergent work.
3. For a new operation commit intent, child task and projection together before external I/O. On a durable wait discard the evaluator; wake on committed results. Persist settlement before making its value visible to replay. A crash before commit cannot expose a provisional result.
4. Give each remote attempt a stable launch ID derived from operation identity and attempt number. Reconcile by executor identity/labels after a lost reply. If uniqueness cannot be established, suspend with `launch_uncertain`; never blindly relaunch. A deliberate retry after a confirmed failure gets a fresh attempt ID and consumes budget. No implicit retry of uncertain side effects.
5. `parallel` freezes its input order and assigns each index a separate branch path. Branches share no mutable state: reject unsupported captures or evaluate with isolated immutable captures. Admit in index order under runtime limits; persist scheduling decisions that affect replay. Return results in input order regardless of completion order. Settle all branches before raising an aggregate error ordered by index. Empty input returns `[]`. Writable branches on one checkout coordinate through the durable checkout queue: a queued writer waits for active readers and late readers wait behind an earlier writer; `isolated-worktree` remains refused until a verified per-branch checkout exists. Declared-intent readers (omitted or explicit `read-only`) may overlap under either ordinary operator grant even though `hc` does not enforce read-only; readers never overlap an active exclusive writer or inspection hold.
6. Checkout ownership is keyed by the canonical Git worktree of the call's resolved `cwd` (aliases/subdirectories collapse; distinct linked worktrees differ; non-Git writers are refused). A home-wide queue admits the leading reader batch or oldest writer only when it is allocated a slot/attempt and exact lease/generation; waiting consumes neither. Ownership lasts through verified stop/cleanup and restart, and every release/acknowledgement is fenced by checkout, run, operation, attempt and generation. A possible writer launch that stopped without a valid outcome holds for inspection and suppresses automatic retry; only an authenticated operator acknowledgement of the current checkout releases it, leaving failure intact. No automatic Git reset/clean/stash/commit is performed.
6. `ctx.exec` operations freeze the command name/arguments, policy definition digest, resolved argv and authorized `cwd` before launch; nonzero exits settle a bounded result, timeouts/failed starts are typed failures with no implicit retry, and restart after a possible launch suspends `launch_uncertain` instead of running the command again. `sleep` records an absolute wake instant once; overdue waits settle on recovery. Gates persist ID, question, choices and decision; opted-in `withComment` gates also commit the bounded operator comment in the result object. First authorized decision wins atomically; an identical request replay is idempotent. A second conflicting decision returns `gate_already_decided`. Never re-open a decided gate on replay.

### Lifecycle

`queued → running ↔ waiting → completed | failed | cancelled`. `waiting` means no runnable work and a pending external dependency. `suspended` requires operator intervention. Terminal state is immutable. An uncaught operation error fails the run; policy violations, cancellation, replay mismatch and resource exhaustion cannot be caught to evade enforcement. Cancellation durably fences further dispatch before best-effort remote cleanup. Report unresolved workers separately; never claim cancellation rolled back their changes.

## 6. Trust and resource limits

Workflow source is trusted like `hc` workers and can exercise the operator's authority; never run untrusted workflows. `node:vm` is used for deterministic replay, not as a security boundary. Evaluate and validate source out of process in separate supervised Node helper processes (macOS and Linux; no OS sandbox, namespaces, chroot, mounts, seccomp, root or sysctl/AppArmor changes) with a fixed minimal environment (no RPC token), private per-run work/tool directory, bounded message frames, evaluation CPU/wall-time/heap limits, a sampled 256 MiB aggregate workload-tree RSS monitor, termination and fail-closed monitoring; there is no optional sandbox mode or silent fallback. A C compiler and Node-API headers are needed at runtime for the shipped native lock/RSS-monitor addon (`assets/v2/native.c`). Import checks, `Math.random` rejection and VM restrictions including `Date`, `Intl` and `performance` are preserved. Unsupported hosts or missing pinned assets/accounting fail closed (`unsupported_platform`/`isolation_unavailable`/`resource_monitor_unavailable`). Frozen artifacts, history, versions, budgets, resume and worker policy are compatible and unchanged. The daemon validates every command independently. The evaluator never receives the RPC token or direct database access.

The operator configures allowed project roots, roles, `hc` executor targets, write access, mandatory approvals, maximum operations, parallel workers, attempts, run deadline and stored bytes. Require finite limits. Count reservations atomically before dispatch across all branches. Program options and per-call `timeoutMs` may narrow limits only. Current operator revocations override frozen grants. Deny missing grants. Dollar caps are not enforceable when adapters do not report usage; reject a required unsupported cap rather than estimate it.

A worker launched through `hc` (the only enabled backend) has the operator's local authority. A git worktree is not a security sandbox, and readers are trusted cooperating intent rather than confinement. Do not claim that role names, prompts, post-run git checks or the shared-checkout queue restrict that authority. The operator's `workers.write` grant applies to every authorized role/root in the home, so pilots use a dedicated narrow home with trusted templates; tests, generators and formatters that write count as writers. `enforcesReadOnly` and `enforcesWorktreeIsolation` are false and surfaced in diagnostics. Only trusted workers may run without separate worker isolation. Do not grant the author or worker an approval capability for a mandatory human gate. A shared local account and token cannot prove human identity: require separately controlled approval credentials or refuse that policy. A voluntary SDK gate is not a security control.

Prompts, source, inputs and results may contain sensitive data. Keep replay material private; omit it from default logs and events. Never persist executor credentials in workflow records. Bound outputs explicitly; reject oversized replay values rather than silently truncating them. Complete run data and receipts are retained for the run lifetime with no automatic deletion or public deletion API; only transient helper data and an owning process's own temporary files are reclaimed automatically, and stale staging files are preserved. Document retention and the explicit offline deletion procedure before release (`docs/v2-security.md`).

## 7. CLI and observability

All commands support `--json`, except streaming output uses `--jsonl`. Diagnostics go to stderr. Errors carry stable `{code, message, runId?}`. Proposed exits: 0 successful command, 1 runtime/terminal failure, 2 usage or validation, 3 daemon/auth, 4 waited too long. `status` succeeds for a readable failed run. `wait` reports the terminal result and exits 1 for failed/cancelled runs; a client timeout never cancels the run. Suspension returns immediately with a reason instead of hanging.

`ls` lists runs; `status` includes realized operations, parent paths, attempts, targets, timing, pending gates, budget counters at resolution, and for `exec` operations the command name, timing and exit code without output; plus checkout requests with resolved mode, waiting/held reason, blocking run/attempt when assigned, generation, opaque checkout reference and both enforcement flags. `watch --jsonl` carries bounded `checkout_waiting`, `checkout_held` and `checkout_acknowledged` events without paths, prompts, diffs or results. `argos checkout acknowledge --run <id> --attempt <id> --generation <n> --checkout <opaque-id>` is the authenticated recovery command. `gates` lists outstanding decisions. `watch --after <cursor>` streams committed events with monotonic per-run cursors; reconnect resumes after the cursor or explicitly requests a fresh snapshot if history expired. `wait --until gate-or-terminal` checks current state and subscribes without losing a concurrent transition. Never invent future nodes for a dynamic workflow.

## 8. Delivery order

1. **Feasibility:** prove supervised evaluation, deterministic branch replay, pi-durable atomicity and concurrent daemon startup. Record decisions and unsupported platforms before choosing dependencies.
2. **Vertical slice:** submit a file or stdin, run two sequential calls through one adapter, inspect and recover after process death, with limits and cancellation enforced.
3. **Dynamic execution:** typed results, bounded fan-out, failure handling, timers, gates and streaming CLI. Validate the §2 journey end to end.
4. **Cutover:** Paseo and Rex ports are deferred under the 2026-12-24 hc-only decision; no second adapter is required for this release. Remove v1 YAML, browser assets, UI build and packaging assumptions from the v2 distribution. Publish a clean-start guide; leave v1 data untouched.

## 9. Release gates

| Scenario | Required evidence |
|---|---|
| 20 simultaneous cold CLI clients | One storage owner; distinct requests admitted once; duplicate request returns one ID |
| Author exits immediately after submission | Run completes independently; a new client retrieves the result |
| Kill after intent, after remote launch before reply, and after settlement | Adopt or suspend uncertain attempts; no duplicate confirmed worker; settled calls replay without launch |
| Parallel results arrive in reverse order across restart | Stable index order, same branch identities, no budget overrun or duplicate work |
| Edit workflow while waiting; restart with incompatible SDK | Original artifact runs or suspends explicitly; edited source never silently replaces it |
| Gate race, timer overdue, cancel during fan-out | One winning decision, original wake instant, no dispatch after cancellation fence |
| Forbidden import, runaway loop, oversized result, forged command | Refusal or bounded termination; daemon and unrelated runs remain healthy |
| Clean installation beside v1 | No browser dependency or manual server startup; v1 files and schedules unchanged |
| Writable workers on one checkout (W01–W12) | Legacy replay unchanged; denied writers launch zero times; one active writer/zero overlapping readers through aliases; queued writer precedes late reader; distinct checkouts overlap; crash/cancel/invalid-output holds prevent duplicate edits until verified cleanup and explicit acknowledgement; real `hc` fixture writes once and reader sees marker after cleanup with originals intact |

**Blocking decisions before implementation:** select and test the supervised helper/TypeScript toolchain, map replay to the pinned pi-durable APIs, choose portable locking and detached startup mechanisms, specify operator configuration and numerical limits, and establish a credible approval boundary. If transparent async replay cannot be made deterministic, narrow the SDK or use explicit resumable functions; do not silently downgrade recovery guarantees.
