# Argos v2 Phase 11 real `hc` smoke (`npm run test:v2:hc`)

This is the opt-in real-adapter check for the Phase 11 vertical slice and the Phase 14 §2 review
journey. It is deliberately separate from `npm test` and `npm run test:e2e`: it starts a real
operator-provisioned `hc` 0.1.23 core and runs two deterministic local fixture calls plus the exact
§2 review workflow (file and stdin, clear/zero reviews, gate accept/reject with `wait --until
gate-or-terminal`, `watch --jsonl`, `status` and `decide`) through the built v2 CLI, an isolated
daemon, a new client `wait`, and a repeat across daemon death. A missing prerequisite **fails** the
check; it is never skipped. No model, external agent, host `hc` service, user template, or network
is used.

## Prerequisites

- Node.js `>=22.19` in the repository checkout, with dependencies installed and the workspaces
  built (`npm run build`; `npm run test:v2:hc` runs the build itself).
- Operator-provisioned `hc` 0.1.23:
  - macOS host: `/Users/dt/.local/bin/hc`
  - Linux Orb `argos-v2`: `/home/dt/.local/bin/hc` (repository at `~/argos`)
- Set `HC_BIN=<path>` to use an explicit binary. The test verifies `hc --version` is exactly
  `hc 0.1.23`.

The suite has two tests. The first runs the Phase 11 sequential/review smoke under one
`/tmp/argos-v2-hc-real-*` (`0700`) root with unique `HC_SESSION=argos-v2-p11-<hex>`. The second is
**W12** on its own fresh `/tmp/argos-v2-hc-real-*` root with unique `HC_SESSION=argos-v2-w12-<hex>`;
it initializes a disposable Git checkout inside `project`, commits two original tracked files,
policies `workers.write: "shared-checkout"` with `writer`/`reader` roles on the local fixture
template, runs a deterministic writer (`W12-WRITER marker=w12-marker.txt ledger=w12-ledger.txt`,
explicit `write: 'shared-checkout'`) then a reader (`W12-READER marker=w12-marker.txt`,
`write: 'read-only'`), and asserts one writer launch in the separate ledger, one exclusive marker
creation, reader observation only after writer cleanup is verified (durable attempt `cleanup:
"done"`, `stopVerified: true`, `checkoutHeld: false`, empty checkout requests, isolated `hc`
`live: 0, finished: 0`), and unchanged original tracked files/no `git diff`. Both tests share the
same fresh-root per-test environment shape: `user-home`, `v2home`, `project`, `tmp`, private
`config`/`state`/`run`/`data`/`cache` roots (and `worker` for the copied fixture). It constructs a minimal environment (only `PATH`, those
temp `HOME`/`XDG_*`/`TMPDIR`, `HC_SESSION`, locale, `ARGOS_V2_HOME`) so inherited `HC_*`/routing is
cleared and no default `hc` session/socket/user templates can be read. Automatic tests use an
explicit private routing endpoint (a temp-root socket or an absent temp socket); malformed or
empty `HC_SOCKET`/`XDG_*`/`HC_SESSION` values are refused before spawning or probing rather than
falling back to a default endpoint. Before any terminal action this suite asserts the resolved
endpoint is `$XDG_RUNTIME_DIR/herdr-core/<session>.sock`, lies under the temp root, and did not
pre-exist. The template `argos-v2-smoke` (or `argos-v2-w12` for W12) is generated fresh in the temp
`XDG_CONFIG_HOME/herdr-core/templates` and runs the copied deterministic fixture
`packages/core/test/e2e/v2/fixtures/hc-worker.mjs` with the absolute Node executable. The fixture
answers `Call one`/`Call two` as `{step, ok}`, answers the §2 review prompts (planner goal returns
bounded `{areas}`; zero goal → `[]`, blocked/risk → `["login","billing"]`, failure →
`["good","bad"]`, otherwise `["login","session"]`; `Review <area> for: <goal>` returns
`{blocked, summary}` with billing/risk blocked), and answers W12 prompts: `W12-WRITER` appends one
`writer-launch` line to the separate ledger then creates the marker with exclusive `wx`
(returning `{written: true}`, or `{written: false}` if it already exists), while `W12-READER`
returns `{marker: <file contents>}` without modifying anything. It emits the existing framed result
with byte count/SHA-256 when done.

## Session-capable templates (issue #56)

A template is session-capable only when the operator lists its canonical `hc/<template>` target in
policy `sessionTemplates`. Such a template receives session sends as the first-message text
`ARGOS_V2_SESSION_V1 <json>` with `{prompt, resume, checkoutNotice}` (`resume` is `null` for the
first send; `checkoutNotice` warns that the checkout is not held between messages on continuation)
and must print a framed JSON body `{"resume":"<private id>","output":<schema value>}` or
`{"sessionLost":true}` using the existing `ARGOS_V2_RESULT_BEGIN bytes=... sha256=...` framing.
The deterministic `hc-worker.mjs` fixture implements this session envelope protocol (returning
`{resume, output}` and `{sessionLost:true}` for a session-lost prompt) and is exercised directly
through disposable local processes with no operator `hc`; ordinary prompts beginning (after
leading whitespace) with the reserved `ARGOS_V2_SESSION_V1 ` prefix are refused before launch.
Non-session calls and existing templates keep the raw prompt and plain result body unchanged.

## Commands (exact, repeatable)

macOS host:

```sh
cd /Users/dt/code/github.com/argos
npm run test:v2:hc
# equivalent explicit prerequisite:
HC_BIN=/Users/dt/.local/bin/hc npm run test:v2:hc
```

Linux Orb `argos-v2` (from the VM's checkout at `~/argos`):

```sh
orb -m argos-v2 bash -ec 'set -eo pipefail
cd ~/argos
HC_BIN=/home/dt/.local/bin/hc npm run test:v2:hc'
```

## What the journey does and expected JSON

1. **Author submits and exits.** The CLI resolves the caller's cwd, reads the fixture workflow
   `packages/core/test/e2e/v2/fixtures/two-calls.ts.txt` once, sends one authenticated
   `run.submit` with `--input-json '{"goal":"phase11"}' --request-id hc-real-1`, and returns after
   durable admission (the author process has exited before waiting):

   ```json
   {
     "runId": "<run-id>",
     "status": "queued"
   }
   ```

2. **New client retrieves the terminal value.** `argos wait <runId> --timeout 2m --json` uses
   durable state plus host wake notifications in bounded server slices; only this explicit wait
   prints the result:

   ```json
   {
     "runId": "<run-id>",
     "status": "completed",
     "terminal": true,
     "result": {
       "first": { "step": 1, "ok": true },
       "second": { "step": 2, "ok": true },
       "goal": "phase11"
     }
   }
   ```

   The two sequential `ctx.agent` calls each launch one real `hc` terminal through the frozen
   `hc/argos-v2-smoke` target, read exactly one framed structured result, settle in history, and
   remove the terminal (the test verifies `server.status` has `live: 0`, `finished: 0`).

3. **Public status is bounded and private-data free.** `argos status <runId> --json` projects the
   realized operations, attempts, timing, targets (`hc/argos-v2-smoke`), budgets, suspension reason
   and unresolved workers — never prompts, arguments, schemas, source bytes or replay results.
   The test asserts both operations are `settled`, two attempts are settled, unresolved workers is
   empty, and the output contains neither prompt text nor the source.

4. **W12 writable-worker journey.** The second test runs a real `hc` writer (explicit
   `write: 'shared-checkout'`) under a dedicated temp home, waits for the durable result `{out:
   {written: true}}` and verified cleanup/ownership release (status attempt fields and isolated
   `hc` server status), then runs the reader (`write: 'read-only'`) and asserts `{out: {marker:
   "written-once\n"}}`, one ledger line, one marker creation, unchanged originals and no tracked
   diff. It never reuses host `hc` state/config/sessions/sockets and removes only its owned temp
   root/daemon/core processes.
5. **Repeat across daemon death.** The test `SIGKILL`s only the v2 daemon (not the isolated hc
   core). A fresh CLI client auto-starts a new owner, resubmits the identical `hc-real-1` payload
   and gets the original `runId` back, then submits a second run `hc-real-2` with
   `{"goal":"phase11-second"}`, exits, and a new client `wait` returns the completed two-call
   result `{ first: {step: 1, ok: true}, second: {step: 2, ok: true}, goal: "phase11-second" }`.
   Only the owned hc core and daemons are touched; the host's default `hc` service is never
   started, queried or stopped.

6. **§2 review journey on the same isolated core (Phase 14).** `argos validate review.ts --json`
   succeeds; a file run with `{"goal":"Review the login flow"}` completes `result: "clear"` with
   two settled reviews (`login:ok`, `session:ok`), a `watch --jsonl` event stream ending in
   `watch_end` and no prompt/summary leakage in status or events. A file run with
   `{"goal":"Review the risks in login"}` parks at the gate (`wait --until gate-or-terminal`
   reports one pending `Accept the reported risks?` gate), `decide ... accept` completes it
   (`result: "accept"`, `billing` blocked), `watch --jsonl` carries `gate_decided` and
   `run_completed`, and `wait` returns the terminal value. A stdin run (`run -`) with a risk goal is
   decided `reject` and completes `result: "reject"`. A `{"goal":"Review zero areas"}` run
   launches no reviewer and completes `result: "clear", reviews: []`. The isolated hc core reports
   `live: 0, finished: 0` afterwards. Every command is the exact §2 CLI form with `--json` /
   `--jsonl`; no fake switch is injected into the shipped CLI.

The fixture program reports OSC 7501 `idle` before reading its prompt, `working`, clears the
screen, writes exactly one independently verifiable block

```text
ARGOS_V2_RESULT_BEGIN bytes=<decimal UTF-8 bytes> sha256=<64 lower-case hex>
{"step":1,"ok":true}
ARGOS_V2_RESULT_END
```

and reports `done` before exiting 0. The step number comes from the prompt text (`Call one` /
`Call two`), so prompt delivery is exercised too. The adapter parser verifies the frame's byte
length and SHA-256 and validates the nested JSON against the frozen schema; it does not use a
terminal `complete: true` as proof of full output.

## Cleanup and owned resources

The test's `finally` block (and each cleanup step) handles only resources it created:

- stop/kill its v2 daemon processes (normal CLI `daemon stop` then owned-pid cleanup), deleting
  the temporary `v2home` with them;
- stop the isolated hc core with `hc server stop --json` under the same temp environment, wait for
  the isolated socket to disappear, and kill only processes whose command line names the exact
  fresh temp root if needed;
- remove only that temp root. No host hc config/state/session/socket, user template, repository
  file, or user data is written or removed.

## Limits and honest caveats

- **`terminal.read` / screen semantics.** `HC_WORKER_READ_LINES = 0` requests hc's screen window
  (120 lines on tested 0.1.23), not full scrollback history. `complete: true` means only that the
  requested window is present; it does not prove no earlier output was discarded. The fixture
  therefore clears the screen and emits a framed result whose byte count and SHA-256 are verified
  independently; an earlier discarded prefix, truncation, second block or surrounding prose is
  refused as `invalid_output` and is never truncated to a valid value. `lines` bounds lines, not
  per-line bytes; the production client's 8 MiB response-line cap is enforced on each complete
  response's raw UTF-8 bytes before decoding/parsing, regardless of newline chunk boundaries
  (and while buffering an incomplete line), with exact-boundary responses accepted.
- **Remote reconciliation limits.** A lost launch reply is reconciled only by the frozen labels
  (`argos/v2/launch`, run, operation digest, attempt, executor, target digest, project digest,
  mode) and verified unique terminal identity. The nonsecret digest of the effective endpoint and
  session is persisted before launch crossing; adoption, polling, relaunch and destructive
  cleanup refuse a changed or missing route on restart and preserve reservations for
  reconciliation on the original route. Zero matches on the verified original route prove
  absence before a new launch; two matches, an unreadable scan or an unverifiable identity
  suspend as `launch_uncertain` and never blind-relaunch, and an unknown machine stays
  unresolved. Confirmed cleanup clears only the current unresolved record and keeps attempt
  history. Real hc reports a resolved `sh -c <template command>` argv and the template
  name in `terminal.template`; the adapter requires that command to equal the trusted template
  command from `templates.list` (or, for the deterministic test port only, the template form when
  the trusted command is exactly the template name) and verifies template, name, labels, cwd and
  frozen target on launch, adoption, polling and cleanup. Any command or malformed argv mismatch
  fails closed before destructive cleanup. A resumed worker may see
  changed project files or external state; this is not exactly-once remote execution.
- **Cleanup is best effort after settlement.** The adapter kills a live owned terminal before
  `terminal.rm` and reports unresolved cleanup explicitly instead of claiming rollback. A
  `launch_uncertain` suspension records the unresolved remote worker separately; an operator must
  reconcile it.
- **Streaming limits.** `watch --jsonl` streams a bounded retained event window (`queuedEvents`
  configured in the operator policy) with monotonic per-run cursors. If an older cursor has
  expired, reconnect explicitly with `watch <runId> --snapshot --jsonl` or with `--after <last
  cursor>` while it is still retained; a slow reading peer is detached rather than blocking
  commits. See `docs/v2-cli.md` for frame shapes, exit codes (0–4), stderr error records and the
  reconnect procedure.
- **Write intent is trusted-worker intent.** `hc` runs with the operator's local authority; the
  candidate policy accepts `trusted` workers with `workers.write` `read-only`, `shared-checkout` or
  `isolated-worktree`, and the candidate `hc` adapter advertises `read-only` + `shared-checkout`
  with `enforcesReadOnly: false` and `enforcesWorktreeIsolation: false`; `isolated-worktree` is
  still refused. Omitted/read-only calls stay readers; shared writers require an exact admitted
  exclusive canonical-Git-worktree owner/lease/generation, durable queue ordering, verified-cleanup
  ownership and explicit acknowledgement for failed-writer inspection holds (no auto-retry, no
  automatic reset/clean/stash/commit). No Claude permission switches or Herdr Core changes were
  added; the trusted template/cwd/permissions/protocol are unchanged. Tests, generators and
  formatters that write count as writers; a successful edit proves no enforcement property.
- **Operator-only pilot.** For any manual pilot use a dedicated narrowly rooted private home and
  trusted templates with no other home on that checkout. Before any `/impl` use, run an opt-in
  Claude Code smoke in a disposable checkout with the operator's normal permissions and record
  approval prompts as harness configuration outcomes; then use one workflow with one explicit
  implementation writer followed by two read-only reviewers. Missing real prerequisites (hc 0.1.23,
  isolation/helper tooling, Linux/Orb evidence) are red gates, not skips. Rollback: revoke shared
  access first, confirm queued writers cannot launch, drain/reconcile owners, inspect/acknowledge
  verified holds, then check no unresolved writer/incompatible live record before considering a
  downgrade; preserve history and edits.
- **No shipped test switches.** The real suite injects nothing into shipped binaries: it uses the
  normal CLI/daemon path, an isolated operator-like policy in a fresh temp home, and a local
  fixture template. The deterministic test-port crash windows stay in the separate E2E suite
  (`packages/core/test/e2e/v2/vertical.test.ts`), which uses an in-test owner process and an
  independent JSONL launch ledger.
