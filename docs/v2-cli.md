# Argos v2 CLI and streaming inspection (Phase 14)

2026-12-24 · Public entry: `argos` (`packages/cli/dist/index.js`).
Every command is an authenticated client of the local v2 auto-daemon; `validate` is the only
offline command and never opens a home, SQLite or a worker. `argos run` never opens SQLite.

## Supported commands

| Command | Output (`--json` unless noted) | Exit |
|---|---|---|
| `validate <file\|-> [--json]` | artifact summary; offline isolated compiler | 0 valid, 2 invalid/usage |
| `run <file\|-> [--input-json <json>] [--request-id <id>] [--continue-from <runId>] [--json]` | `{runId, status}` after durable admission; `-` reads the same source bytes from stdin; `--continue-from` reuses the settled prefix of an immutable earlier run in the same project | 0, 2 validation/refusal, 3 daemon/auth |
| `ls [--json]` | `{runs: RunSummary[]}` | 0 |
| `status <runId> [--json]` | bounded `RunDetail`: realized operations, parent branch paths, attempts, targets, timing, pending gates, budgets, unresolved workers and failure; `exec` operations add `command`, `exitCode` and timing but never output; **exit 0 for a readable failed run** | 0, 2 usage, 3 daemon/auth |
| `cancel <runId> [--json]` / `resume <runId> [--json]` | `{runId, status}` | 0, 2, 3 |
| `wait <runId> --timeout <dur> [--until terminal\|gate-or-terminal] [--json]` | result envelope; only a completed terminal result carries `result.value`; `gates` lists pending gates for `gate-or-terminal` | 0 completed/gate/suspended, 1 failed/cancelled/**runtime**, 2 usage, 3 daemon/auth, 4 client timeout |
| `watch <runId> [--after <cursor>] [--snapshot] [--jsonl]` | JSONL frames (`--jsonl`) or concise lines | 0 clean stream end, 1 runtime/stream error, 2 usage, 3 daemon/auth |
| `gates [--json]` / `decide <runId> <gateId> <decision> [--comment] [--request-id] [--json]` | pending gates / decision receipt; comments are capped at 4,000 characters and refused above it, never truncated | 0, 1 conflict/runtime, 2 usage, 3 daemon/auth |
| `checkout acknowledge --run <id> --attempt <id> --generation <n> --checkout <opaque-id> [--json]` | authenticated acknowledgement of one matching held writer after verified termination; leaves the attempt failed and releases only that hold | 0, 2 usage/refusal (`request_conflict`), 3 daemon/auth |
| `daemon start\|status\|stop [--json]` | lifecycle status | 0 ok, 1 runtime, 2 usage, 3 daemon/auth |

JSON and JSONL payloads go to stdout; diagnostics (human text or, for `--jsonl`, one stable
`{code, message, runId?}` JSON object per failure) go to stderr. Every command supports `--json`
except `watch`, whose streaming form is `--jsonl` (passing `--json` to `watch` is a usage error,
exit 2). Exit codes are exactly **0** command success, **1** runtime/terminal failure, **2**
usage/validation, **3** daemon/authentication, **4** client wait timeout. `timed_out` exits 4 and
never cancels the run.

## The §2 review journey

```sh
argos validate review.ts --json
argos run review.ts --input-json '{"goal":"Review the login flow"}' --request-id review-42 --json
argos wait <runId> --until gate-or-terminal --timeout 5m --json
argos status <runId> --json
argos decide <runId> <gateId> accept --json
argos watch <runId> --jsonl
```

`run -` accepts the same source on stdin and produces the same artifact, digest and receipt
semantics. Planner areas are dynamic: zero areas launch zero reviewers and complete `clear`;
three areas launch three reviewers with `concurrency: 3`; a reviewer failure is an operation
failure and fails the run (`parallel_failed`), never a clean result. A blocker opens one voluntary
gate; `accept` and `reject` both settle it once, and an identical decision request replay returns
the same receipt.

## Continuing a new run (`--continue-from`, issue #57)

```sh
argos run plan.ts --input-json '{"goal":"Review the login flow"}' \
  --continue-from <runId> --request-id plan-43 --json
```

The new run has its own run ID, source/artifact, input, limits, policy check and receipt, and
records the source run ID. It compares operations against the source history in order per branch
(including `ctx.parallel` branches): while position, kind and canonical arguments/schema digest
match and the old result is settled, the result is copied and no worker/command/gate/sleep starts.
At the first difference, that operation and all later operations in that branch run again; other
branches keep matching prefixes. Changed prompt, role, schema, write mode, `cwd`, `timeoutMs` or
input that changes an operation's arguments makes it run again. Failed or pending/uncertain
operations are not copied; `ctx.session` sends are not copied (private resume IDs never transfer).
Copied operations count against the new run's operation/attempt budgets and replay cap and are
rechecked against current policy/project/checkout before reuse.

Refusals: `run_active` while the source run is active or has an active worker, unresolved worker
or held checkout; `run_unknown` for a missing source run; `project_not_allowed` for another project
or checkout. Same `--request-id` with identical source/input/options/continue-from replays the same
new run; changed payload returns `request_conflict`.

**Argos copies results, not files.** The checkout is never restored or rewritten by continued runs;
the operator must ensure the working tree agrees with any copied results before relying on them.
`status --json` includes `run.continueFromRunId` and each operation's `copiedFromRunId`; human
`status` prints `continuedFrom=<runId>` and `copiedFrom=<runId>`. Results, prompts and gate comments
stay private.

## Writable workers, status/acknowledge and rollback

Status JSON/human (`argos status <runId> --json`) includes `run.checkout.enforcesReadOnly: false`,
`run.checkout.enforcesWorktreeIsolation: false` and `run.checkout.requests[]` with the resolved
`mode`, `state` (`waiting` or `held`), `reason` (`queue`, `capacity` or `inspection_hold`),
blocking run/attempt when assigned (a queued blocker has no attempt/generation yet), the assigned
generation and an opaque 64-hex checkout reference (`checkout`), never an absolute path, prompt,
diff or result. Attempts list `workerWriteMode`, `generation`, `checkoutHeld`, `inspectionHold`
and `stopVerified`. `watch --jsonl` includes bounded `checkout_waiting`, `checkout_held` and
`checkout_acknowledged` events plus the same snapshot projection.

Operator recovery walkthrough for a held writer (\`argos checkout\` supports only \`acknowledge\`):

```sh
argos status <runId> --json
# inspect the actual checkout; verify the matching worker terminal terminated/cleaned up
argos checkout acknowledge --run <runId> --attempt <attemptId> --generation <n> \
  --checkout <opaque-checkout-ref> --json
```

The daemon re-resolves canonical checkout identity and transactionally compares the current held
owner, generation, lease, opaque checkout ref and durable verified termination proof, then records
the bounded acknowledgement and releases only that hold. It leaves failure intact and is not a
retry; a stale/mismatched/live/unverified/duplicate acknowledgement is refused without mutation
with `request_conflict` (validation exit 2) and cannot release a newer owner. Acknowledgement never
resets, cleans, stashes, commits or discards edits. Retrying requires a new explicit workflow
decision/run.

Rollback: edit the dedicated home policy to `workers.write: "read-only"` first and confirm queued
writers do not launch and new writer calls fail `policy_denied`; drain/reconcile existing owners;
inspect and acknowledge any verified inspection hold; verify no unresolved writer or incompatible
live records remain before considering a compatible daemon downgrade. Keep private history and
checkout edits. A downgrade is unsafe while unresolved writer records remain. Legacy histories
without call intent replay as readers with identical hashes and zero relaunch.

## `wait --until gate-or-terminal`

The daemon reads run state, the high-water cursor and pending gates in one atomic snapshot after
registering its host wake subscription. A transition committed while the snapshot or subscription
is being established is delivered as a catch-up wake, so no decision or terminal transition is
lost between them. `--until gate-or-terminal` returns as soon as a pending gate, a terminal state
or suspension exists; a terminal wait also returns immediately with a reason for a suspended run.
Each server slice is bounded (`V2_RUN_WAIT_MAX_SLICE_MS` = 10 s) and the client loops with one
monotonic absolute timeout. A client timeout leaves durable run state, gates and workers untouched.

## `watch` streaming, cursors and reconnect

Every committed operator event has a monotonically increasing per-run `cursor`, assigned in the
same durable transition commit as the run-state change. The durable event view is bounded by the
operator `queuedEvents` limit: when active events would exceed the retention window (`queuedEvents`
minus the terminal-failure reserve), the oldest events expire while the newest cursors remain
authoritative. A terminal failure event always has a retained slot.

`watch <runId> --jsonl` writes one strict JSON object per line:

- **event**: the `EventEnvelope` contract object `{protocol, version, type:"event", runId, cursor,
  at, event, detail?}`. It contains only realized operation ids/keys, branch paths, attempts,
  targets, gate identities/choices, timing and terminal status/code — never prompts, source bytes,
  schemas, replay results, reviewer summaries or gate comment text. For `exec` operations the intent/settled/failed
  events carry the command name, and settled events carry `exitCode`, `startedAt` and `durationMs`;
  human `watch` prints these with `at`, while command output tails stay private.
- **snapshot**: `{protocol, version, type:"snapshot", run: RunDetail}` — a bounded public status
  projection (same privacy rules as `status`), emitted only when `--snapshot` is requested.
- **watch_end**: `{protocol, version, type:"watch_end", runId, status, cursor, terminal}` — clean
  end of the stream once the run is terminal.

Frames arrive in committed cursor order strictly after the starting point. Without `--after`,
`watch` replays every retained event and follows live transitions until the run is terminal. With
`--after <cursor>` it replays strictly after that cursor (the client keeps the last line's
`cursor`) and follows until terminal.

- **Reconnect after a cursor:** if the stream is interrupted (client exits, daemon stops/dies, or
  a slow peer is detached), rerun `watch <runId> --after <lastCursor> --jsonl`. Already printed
  events are never repeated; events committed while disconnected are delivered from the retained
  window.
- **Expired cursor:** if any event after the requested cursor has expired, the daemon refuses with
  stable code `cursor_expired` (carrying `runId`) rather than silently skipping history. Request a
  fresh snapshot explicitly with `watch <runId> --snapshot --jsonl` (combining `--snapshot` with an
  old `--after` still takes the snapshot); it emits the current public `RunDetail` at the current
  cursor and follows from there. A cursor ahead of the committed cursor is `invalid_params`.
- **Bounded subscriber queues and slow peers:** each watch connection has a bounded in-memory frame
  queue (`V2_WATCH_QUEUE_LIMIT` = 32 frames) and a stall budget (`V2_WATCH_QUEUE_STALL_MS` = 2 s);
  durable commits only notify subscribers and never wait on a socket write. A peer that stops
  reading fills its queue or socket and is detached (connection closed) instead of retaining
  unbounded memory or blocking run transitions; the client reports `daemon_unavailable` (exit 3)
  and reconnects with `--after` or `--snapshot`. Watch requests also stop on `daemon stop`; they
  never cancel the run.
- **Event retention:** the event window is independent of the complete replay history; a
  long-lived run continues committing after old operator events expire. `events.watch` requires
  authentication and the same home/protocol handshake as every other RPC method.

## Distribution, clean builds and offline release checks

The public `argos` bin is `packages/cli/dist/index.js` (`packages/cli/package.json` `bin.argos`
and `exports["."]`). `npm run build` runs `scripts/clean-dist.mjs` before `tsc -b`, so a rebuild
over a stale `dist/` removes retired files. `packages/cli/scripts/package-smoke.mjs` verifies the
dist file set against the files derivable from `src/` (injecting stale products and rebuilding),
requires each tarball to match its exact file allowlist, installs the three local tarballs in a
private fixture, and exercises installed validation and durable identity. A disposable synthetic
`2.0.0` fixture proves the validator and durable run/artifact records both derive the SDK version
from the installed core package's exact dependency pin, not a hardcoded literal.

`node scripts/check-version.mjs --require-v2-release` accepts only a full stable `X.Y.Z` version
with major >= 2 and rejects malformed or prerelease strings. `release:publish` and every packed
workspace's `prepublishOnly` hook run that guard before any build or publish. The release workflow
labels its registry probe with `scripts/release-resolve.mjs`, which treats only an explicit npm
not-found (E404/ETARGET) as absent and fails closed on authentication, transport, malformed or
unexpected responses; present, absent, partial, repair and dry-run states are tested offline with
stub commands and no registry writes.

## Tests and limits

```sh
npx vitest run --project cli packages/cli/test/v2/inspection.test.ts
npx vitest run --config vitest.e2e.config.ts packages/core/test/e2e/v2/journey.test.ts
HC_BIN=/Users/dt/.local/bin/hc npm run test:v2:hc
```

The writable-workers focus tests are
`npx vitest run --project core packages/core/test/v2/{checkout,checkout-queue,checkout-recovery,checkout-acknowledge,writable-workers,hc,worker}.test.ts`,
`npx vitest run --project cli packages/cli/test/v2/checkout.test.ts`, and the E2E checkout suites.
The deterministic E2E journey starts an in-test owner with an injected local hc fake and exercises
file/stdin, zero/three reviews, reverse completions, no blockers, accept/reject, an injected
decision between snapshot and subscription, reconnect after a cursor, expired cursor + explicit
snapshot, slow-peer detach, timeout-without-cancel, reviewer failure and event/status privacy. The
real `npm run test:v2:hc` suite is isolated and opt-in: it creates a fresh private
`/tmp/argos-v2-hc-real-*` root, `HOME`, `XDG_*`, session and socket, verifies the endpoint is that
fresh temp socket and did not pre-exist, and cleans only owned resources. It uses a local
deterministic fixture template (no model, no external agent, no network, no default hc session).
Automatic suites route hc probing to an explicitly absent private socket or inject in-process
fakes.
