# Argos v2

Argos v2 turns one TypeScript workflow module into a durable run. An agent writes a program that
imports only `@thaodangspace/argos-sdk`, submits it with one CLI call (`argos run`), and exits.
A private local auto-daemon owns the run in SQLite, evaluates the frozen artifact through a
supervised helper, and dispatches worker calls to **herdr-core (`hc`)** terminals. A different agent
or a human can inspect the same run later with `argos status`, `argos wait`, `argos watch`,
`argos gates` and `argos decide`.

**Scope (approved 2026-12-24): `hc` is the only v2 backend.** Paseo and Rex ports are deferred, not
completed. There is no YAML playbook engine, web UI, schedule daemon, TUI, or v1 compatibility
layer in the v2 packages. v1 state (`~/.argos/argos.sqlite`, `token`, `serve.pid`, worktrees and
schedules) is never read, migrated, repaired, chmodded or deleted by v2; a v1 installation must be
drained or stopped separately. No release of these packages is authorized by this checkout.

**Trusted workflow source (#50, 2026-12-30):** workflow source is trusted like `hc` workers and
can exercise the operator's authority; never run untrusted workflows. `node:vm` is used for
deterministic replay, not as a security boundary. Compilation, schema extraction and replay run
in separate supervised Node helper processes with a minimal environment, a private work directory,
bounded frames, CPU/wall/heap and sampled tree RSS limits, termination and fail-closed monitoring;
there is no optional sandbox mode or silent fallback.

## Requirements

- **Node.js `>=22.19.0`** (`package.json`, every workspace manifest, the version guard and the
  contracts share this floor).
- **macOS or Linux** (Windows is refused). Workflow source is trusted like `hc` workers and can
  exercise operator authority; never run untrusted workflows. `node:vm` is for deterministic
  replay, not a security boundary. Compilation, schema extraction and replay run in separate
  supervised Node helper processes with a fixed minimal environment (no RPC token), a private work
  directory, bounded frames, CPU/wall/heap limits, a sampled workload-tree RSS monitor,
  termination and fail-closed monitoring. There is no OS sandbox, optional sandbox mode or silent
  fallback, and no root, AppArmor or other system changes are needed. A C compiler and Node-API
  headers are needed at runtime for the shipped native lock/RSS-monitor addon (`assets/v2/native.c`,
  compiled in a private temp directory and unlinked after load). Import checks, `Math.random`
  rejection and VM restrictions including `Date`, `Intl` and `performance` are preserved.
  Unsupported hosts, missing pinned assets or unavailable accounting fail closed
  (`unsupported_platform`/`isolation_unavailable`/`resource_monitor_unavailable`).
- **herdr-core (`hc`) 0.1.23** for real worker calls, with one deterministic or operator template
  installed. `hc` workers run with the operator's local authority; `read-only` and
  `shared-checkout` are trusted-worker intents, not enforced sandboxes, and `isolated-worktree` is
  refused before launch.
- Linux Orb VM `argos-v2` / CI need no global installs; see
  [`docs/v2-clean-start.md`](docs/v2-clean-start.md).

## Install and clean start

The v2 distribution is three lockstep packages: `@thaodangspace/argos-sdk`,
`@thaodangspace/argos-core` and `@thaodangspace/argos` (the `argos` bin). The candidate tarballs can
be packed and installed into a disposable fixture without a registry release:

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

From a development checkout, invoke the same CLI with
`node packages/cli/dist/index.js --help`. In a real install, `npm i -g @thaodangspace/argos`
provides `argos` once a separately approved v2 release exists. `argos` is an RPC client; only the
daemon opens SQLite, and `argos validate` and `argos --help` are offline.

The complete operator setup (policy, helper prerequisites, v2 state, voluntary decisions, idle
shutdown, reboot restart, credentials, deletion, unsupported hosts, v1 coexistence and missing
usage) is the clean-start guide: [`docs/v2-clean-start.md`](docs/v2-clean-start.md).

## Quick start

An operator writes one strict `<v2-home>/policy.json` (default `~/.argos/v2/`, override
`ARGOS_V2_HOME`) before the first run. A minimal hc-only policy:

```json
{
  "version": 1,
  "allowedProjectRoots": ["/abs/real/project"],
  "roles": { "worker": { "executor": "hc", "target": "hc/claude" } },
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
```

The example uses a 30-minute `attemptMs`; the policy ceiling is 8 hours. Calls may narrow one
attempt with an optional `timeoutMs` in `ctx.agent`/`ctx.exec`. The policy file must be a `0600`
regular file inside a `0700` v2 home; a project cannot grant itself roles, roots, targets, write
access, approvals or limits. See
[`docs/v2-policy.md`](docs/v2-policy.md) for every field and refusal code. Then submit the SDK
example:

```sh
argos validate packages/sdk/examples/review.ts --json
argos run packages/sdk/examples/review.ts \
  --input-json '{"goal":"Review the login flow"}' --request-id review-42 --json
argos wait <runId> --until gate-or-terminal --timeout 5m --json
argos status <runId> --json
argos decide <runId> <gateId> accept --json
argos watch <runId> --jsonl
argos status <runId> --json   # resolved mode, waiting/held reason, blocker, generation, opaque checkout ref
argos checkout acknowledge --run <runId> --attempt <attemptId> --generation <n> --checkout <opaque-id> --json
```

`run` returns `{runId, status}` after durable admission, not completion. Only `wait` returns the
terminal result; `status`, `ls`, `watch` and errors expose bounded operation/attempt/target/timing
projections, never source, inputs, prompts, schemas or results. Exit codes are `0` success, `1`
runtime/terminal failure, `2` usage/validation, `3` daemon/authentication and `4` client wait
timeout. The full command table, streaming/cursor reconnect rules and exit semantics are in
[`docs/v2-cli.md`](docs/v2-cli.md).

## Operator-approved commands (`ctx.exec`)

A workflow can run a named command only when the operator declares it in the optional `commands`
map of `policy.json`:

```json
"commands": {
  "test": { "argv": ["npm", "test"], "timeoutMs": 1200000, "write": "shared-checkout" },
  "echo": { "argv": ["/bin/echo", "ok"], "timeoutMs": 5000, "allowArgs": true }
}
```

```ts
const result = await ctx.exec({ command: 'test' });
if (result.exitCode !== 0) {
  // result.outputTail is the bounded end of combined stdout/stderr
}
```

The daemon spawns the frozen `argv` directly with no shell from the run's project root; the
workflow can only name a policy command and append arguments when `allowArgs` is `true` (default
`false`). Unknown commands, revoked/changed definitions and disallowed arguments fail
`policy_denied` before launch. A nonzero exit is a normal result `{ exitCode, outputTail,
outputTruncated }`; timeout (`attempt_timeout`) and failed start (`operation_failed`) are typed
operation failures with no implicit retry. `ctx.exec` works inside `ctx.parallel`, counts against
operation/attempt/worker/home limits, replays stored results without re-running, and
`shared-checkout` commands use the same durable checkout queue as writable workers. If the daemon
stops or crashes while a command may have started, restart suspends `launch_uncertain` and never
silently relaunches it. `status` and `watch` show the command name, timing and exit code but never
the output. See [`docs/v2-policy.md`](docs/v2-policy.md) and
[`docs/v2-security.md`](docs/v2-security.md).

## Worker sessions (`ctx.session`)

A workflow can continue the same agent context across messages. The role target must be explicitly
opted in as a session-capable template by the operator's optional `sessionTemplates` list:

```json
"sessionTemplates": ["hc/claude-session"]
```

```ts
const dev = ctx.session({ role: 'implementer', write: 'shared-checkout' });
let report = await dev.send({
  prompt: 'Implement phase 1.',
  output: z.object({ files: z.array(z.string()) }),
});
report = await dev.send({
  prompt: `Fix this failure: ${failure}`,
  output: z.object({ files: z.array(z.string()) }),
});
```

Each `send` is a separate durable operation, attempt and checkout lease in history; it starts one
fresh terminal and removes it before the next send, so no terminal or checkout is held between
messages. Replay returns stored results and never sends a message again. A session-capable template
receives an `ARGOS_V2_SESSION_V1` JSON prompt envelope and returns a framed `{resume, output}` or
`{"sessionLost":true}` result; the bounded resume ID is private to history and never appears in
results, `status`, `watch`, events or errors. The checkout is not held between messages, so a
continuation warns that files may have changed. A lost session raises a typed, catchable
`session_lost` failure with no automatic retry, replacement session or silent fallback; the
workflow chooses whether to start a new session. A failed send (including the initial send or a
continuation loss such as `session_lost`) invalidates that handle; further `send` calls fail
deterministically and the workflow must create an explicit new `ctx.session` handle. Ordinary
prompts beginning (after leading whitespace) with the reserved `ARGOS_V2_SESSION_V1 ` prefix are
refused before launch. A template without explicit opt-in is refused `session_unsupported` before
launch. After a crash or
lost reply, argos adopts the unique labelled terminal or suspends `launch_uncertain` and never
sends the message twice. See
[`docs/v2-policy.md`](docs/v2-policy.md) and [`docs/argos-v2.md`](docs/argos-v2.md).

## Continuing a new run from an earlier run (issue #57)

A new run can reuse the settled results of an earlier immutable run in the same project:

```sh
argos run plan.ts --input-json '{"goal":"Review the login flow"}' \
  --continue-from <runId> --request-id review-43 --json
```

The new run has its own ID, frozen source/artifact, input, limits, policy snapshot and request
receipt, and records the source run ID; the old run is never modified. Argos compares new
operations with the old history in order per workflow branch (including `ctx.parallel` branches).
While kind and canonical arguments (including role, prompt, schema, write intent, `cwd`,
`timeoutMs`, input-derived arguments and exec/gate/sleep arguments) are equal and the old result is
settled, the new run copies the stored result and starts no worker. At the first difference, and
for every later operation in that branch, the operation runs again; other parallel branches keep
their own copied prefixes. Only successful settled results are copied: failed, pending or uncertain
operations are never reused, and session sends (`ctx.session`) are not copied so private resume IDs
are never transferred between runs.

Copied operations still consume the new run's own operation/attempt budgets, replay-byte limits
and current operator policy/project/checkout checks; removed roles or revoked projects fail rather
than reusing stale results. `argos run --continue-from` is refused `run_active` while the source run
is non-terminal or has an unresolved worker, active worker or held checkout, `run_unknown` for a
missing source run, and `project_not_allowed` when the source belongs to another project/checkout.
The same `--request-id` and identical payload replay idempotently; a changed payload or different
`--continue-from` is `request_conflict`.

**Argos copies results, not files.** The checkout is not rolled back or rewritten: before relying
on continued work, the operator must ensure the project checkout still agrees with the copied
results (for example, it has not been reset, switched or edited incompatibly after the source run).
`status --json` reports `run.continueFromRunId` and each copied operation's `copiedFromRunId`
(human `status` prints `continuedFrom=`/`copiedFrom=`); prompts, results, comments and source stay
private.

## Writable workers on a shared checkout (candidate)

The operator policy field `workers.write` is the maximum access granted to **every authorized role
and root in that home**. A workflow call must opt in separately with the optional SDK `write`
field; omitted and explicit `read-only` both remain readers. The optional call syntax keeps the
existing SDK signature, result schema and worker response protocol. Example complete policy
fragment for a dedicated pilot home (replace roots/targets with your trusted local templates):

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
// Typed workflow calls: writer opts in; reviewer stays a reader.
const implementation = await ctx.agent({
  role: 'implementer',
  write: 'shared-checkout',
  prompt: 'Implement phase 1 in the current checkout. Leave changes for review.',
  output: z.object({ files: z.array(z.string()) }),
});
const review = await ctx.agent({
  role: 'reviewer',
  write: 'read-only', // or omit write; both normalize to the legacy read-only reader
  prompt: 'Review the current diff. Report issues without modifying files.',
  output: z.object({ blocked: z.boolean(), summary: z.string() }),
});
```

| Operator `workers.write` | Call omitted / `read-only` | Call `shared-checkout` | Call `isolated-worktree` |
|---|---|---|---|
| `read-only` | reader | `policy_denied` before launch | `policy_denied` before launch |
| `shared-checkout` | reader | exclusive admitted writer | `policy_denied` before launch |
| `isolated-worktree` | preserve existing unsupported refusal | `policy_denied` before launch | `write_mode_unsupported` before launch |

Policy denial (`policy_denied`, with frozen/current source) is separate from an adapter capability
refusal (`write_mode_unsupported`). A revoked current grant or role/project denies new dispatch;
existing workers are still adopted, polled and cleaned up. Legacy histories without a frozen call
intent replay as read-only with unchanged artifact/receipt/history bytes. Do not downgrade a daemon
or enable shared writers while unresolved legacy live owners remain: the home raises a writer
activation barrier until they drain/reconcile; a newer daemon keeps compatible history.

**Boundary of the guarantee.** `hc` now advertises `accessModes: ["read-only","shared-checkout"]`
with `enforcesReadOnly: false` and `enforcesWorktreeIsolation: false`; it still refuses
`isolated-worktree`. Both flags are reported in `status`/`watch`. Argos authorizes declared intent
and coordinates cooperating workers on one canonical Git worktree key (declared readers may overlap
as trusted intent, while a writer holds the checkout exclusively and readers wait behind a queued
writer or inspection hold); it does not confine a reader
or prevent an underlying process/template from writing. Treat tests, generators and formatters that
write into the checkout as writers. The grant applies home-wide, so use a dedicated narrow v2 home
with trusted templates and no second home on the same checkout. Ownership covers one worker attempt
including verified cleanup, not an implementation-to-review phase lease; another run may write
between attempts, so use one workflow per checkout for the first pilot. External terminals, other
homes, shared Git refs and detached child processes are outside this guarantee; no automatic reset,
clean, stash or commit is performed.

**Status, recovery and acknowledgement.** `status --json` and `watch --jsonl` show each request's
resolved mode, waiting/held reason, blocking run/attempt when assigned, generation, opaque checkout
reference and both enforcement flags; they never expose absolute paths, prompts, diffs or results.
A writer that may have launched and stopped without a valid result (timeout, invalid output or
transport failure after launch) holds the checkout for inspection and suppresses automatic retry.
After inspecting the actual checkout, an operator releases only that matching hold with:

```sh
argos status <runId> --json   # copy attempt launchId, generation and opaque checkout ref
argos checkout acknowledge --run <runId> --attempt <attemptId> --generation <n> --checkout <opaque-id> --json
```

The daemon re-resolves the canonical identity and requires verified termination, exact current
owner/generation/lease match and authentication; wrong, stale, duplicate, unverified-stop or
mismatched requests fail `request_conflict` (validation exit 2) without mutation. Acknowledgement
leaves the attempt failed and does not retry it; a retry requires a new explicit decision. A stale
acknowledgement cannot release a newer owner.

**Upgrade drain and rollback.** Upgrade: stop new admissions, let legacy live owners drain or
reconcile; if any cannot be mapped the home bars writer activation until drained. Rollback: first
set `workers.write` back to `read-only` and confirm queued writers cannot launch and new writer
requests fail `policy_denied`; drain/reconcile existing owners, inspect any held checkout and
acknowledge it only when termination is verified; verify no unresolved writer records or
incompatible live records remain before considering a downgrade, otherwise keep the compatible
daemon. Preserve private history and all checkout edits; never reset/clean/stash/commit
automatically.

**Operator-only pilot policy.** No automated rollout or `/impl` use is authorized here. Use a
dedicated narrowly rooted private home with trusted templates and no other home on that checkout,
and normal permissions (no injected Claude permission switches or Herdr Core changes). First run an
opt-in Claude Code smoke in a disposable checkout and record approval prompts as a harness
configuration outcome; run it before any `/impl` use. Then run one workflow with one explicit
implementation writer followed by two read-only reviewers. A successful edit cannot prove
read-only enforcement. See [`docs/v2-clean-start.md`](docs/v2-clean-start.md),
[`docs/v2-hc-smoke.md`](docs/v2-hc-smoke.md), [`docs/v2-policy.md`](docs/v2-policy.md) and
[`docs/v2-security.md`](docs/v2-security.md).

## How a run works

1. `argos run` reads the source once, resolves the caller's real `cwd`, and sends source, input
   and request ID over the authenticated private Unix socket to one auto-daemon per v2 home.
2. The daemon authorizes the real project and roles against the current operator policy, compiles
   and schema-extracts the source in the supervised helper, and commits the frozen artifact, input,
   versions, policy snapshot, run, root task, index entry, first event and request receipt in one
   pi-durable SQLite transaction. Identical request payloads replay the original run; changed
   payloads fail `request_conflict`.
3. The root task evaluates the frozen artifact deterministically against one authoritative
   effect history. Agent operations become durable worker attempts with stable launch identities;
   parallel branches have stable paths and input order; gates and sleeps persist absolute wake/decision
   state (opted-in gate comments commit with the result, bounded at 4,000 characters and never
   projected by status/watch). A crash or restart resumes from committed history, replays settled results without
   relaunch, adopts a uniquely labelled hc terminal after a lost reply, or suspends explicitly
   (`launch_uncertain`, `adapter_missing`, `version_incompatible`, `policy_denied`, …).
4. Operator event streams are bounded separately from complete replay history; a slow watcher is
   detached rather than blocking commits. Complete private run data and receipts are retained for
   the run lifetime with no TTL, automatic purge or public deletion API.

## Operator policy and safety

- **hc only:** roles deserialize only with `"executor": "hc"` and canonical `hc/<template>`
  targets. Runtime target validation repeats the same rule before any external call.
- **Trusted workflow source and workers:** workflow source is trusted like `hc` workers and can
  exercise the operator's authority; never run untrusted workflows. `node:vm` is for deterministic
  replay, not a security boundary. The supervised helper withholds ambient APIs for determinism and
  bounds CPU, wall time, heap, sampled tree RSS and frames with fail-closed monitoring, but it is
  not an OS sandbox and there is no optional sandbox mode or silent fallback. `workers.trust` is
  `"trusted"`; `write` is `"read-only"`, `"shared-checkout"` or `"isolated-worktree"`. `hc`
  accepts read-only and (candidate) exclusive shared-checkout under an admitted matching owner;
  both enforcement flags remain false and isolated-worktree is refused. A Git worktree separates
  checkouts; it is not a sandbox. `hc` workers run with the operator's local authority, so only run
  trusted workflows.
- **Voluntary gates only:** mandatory human approval is refused because a shared local account
  and token cannot prove human identity. `ctx.gate({... withComment: true})` returns
  `{choice, comment}` (`comment: null` if omitted); comments are capped at 4,000 characters,
  refused over the limit, and never shown by status/watch/events.
- **Finite limits:** every limit is a positive integer at or below the approved ceiling; request
  options may only narrow them. Oversized replay/result/event values are rejected, never truncated.
- **Private data:** source, compiled artifact, inputs, prompts, results and history live in the
  `0600` SQLite store inside the `0700` v2 home. They are never in default diagnostics, status,
  list views, events, `daemon.json`, logs or error messages. The token is `0600`, never on argv
  or in records, and stripped from the detached spawn environment.
- **Unresolved workers:** no exactly-once claim. Ambiguous or unreadable adoption suspends with
  `launch_uncertain` and records the unresolved worker for explicit operator reconciliation.

Details and the reviewed offline deletion procedure are in
[`docs/v2-security.md`](docs/v2-security.md) and [`docs/v2-policy.md`](docs/v2-policy.md).

## Development and verification

Run from the repository root:

```sh
npm ci                 # reproducible install from package-lock.json
npm run build          # clean-dist + tsc -b for all three workspaces
npm test               # unit/integration suites (process-free)
npm run typecheck      # tsc -b + every workspace test graph
npm audit --audit-level=high
npm run test:e2e       # real CLI/helper processes, sockets and crash/restart suites
npm run test:package   # packs all tarballs, installs one fixture, runs installed CLI/SDK
npm run test:v2:release # installed-tarball release tests: homes, 20 cold clients, v1 coexistence
npm run version:check  # lockstep manifest/pin/Node-floor guard
HC_BIN=/path/to/hc npm run test:v2:hc  # opt-in real hc 0.1.23 smoke + W12 writer/reader in a private temp root
```

`npm test` stays process-free. `npm run test:e2e` builds first and owns process/socket/kill tests
(including `packages/core/test/e2e/v2/commands.test.ts` for `ctx.exec`);
the installed-tarball release suite is separate (`test:v2:release`). The real `hc` suite is
explicitly opt-in, creates only a fresh private temp home/session/socket checked under that temp
root, and fails if `HC_BIN`/the documented hc 0.1.23 prerequisite is missing; it is never run from
automatic tests. See [`docs/v2-hc-smoke.md`](docs/v2-hc-smoke.md) and [`AGENTS.md`](AGENTS.md).

Phase 19 release gates and traceable results are recorded in
[`docs/v2-release-evidence.md`](docs/v2-release-evidence.md). CI runs the test matrix on Ubuntu and
macOS at the Node floor (`22.19.0`) and the current Node CI line; release resolution is tested
offline for present, absent, partial, repair, dry-run and delayed registry reads. Publishing order
for a separately authorized v2 release is SDK → core → CLI behind the version guard, provenance,
`npm-publish` environment approval and explicit operator authorization. No automatic test publishes.

## Layout

| Workspace | Package | Role |
|---|---|---|
| `packages/sdk` | `@thaodangspace/argos-sdk` | author SDK (`workflow`, restricted serializable `z`, `ctx.parallel`, `ctx.agent`, `ctx.session`, `ctx.gate`, `ctx.sleep`, `ctx.exec`, typed errors); no Node/adapter/runtime imports |
| `packages/core` | `@thaodangspace/argos-core` | supervised evaluator assets/helper, policy/home, pi-durable v2 store and replay host, auto-daemon owner, RPC protocol/client, hc worker adapter, local command adapter and shared hc transport/catalog; exports only identity and five narrow v2 subpaths |
| `packages/cli` | `@thaodangspace/argos` | `argos` RPC/detached-client executable; the only `node:child_process` user is `src/v2/spawn.ts`; never opens SQLite or network sockets |

Architecture and invariants: [`docs/architecture.md`](docs/architecture.md) ·
[`AGENTS.md`](AGENTS.md). Product spec: [`docs/argos-v2.md`](docs/argos-v2.md). Security and
retention: [`docs/v2-security.md`](docs/v2-security.md). Policy: [`docs/v2-policy.md`](docs/v2-policy.md).
Clean start: [`docs/v2-clean-start.md`](docs/v2-clean-start.md). HC smoke:
[`docs/v2-hc-smoke.md`](docs/v2-hc-smoke.md).

## License

MIT — see [LICENSE](LICENSE).
