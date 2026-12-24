# Argos v2

Argos v2 turns one TypeScript workflow module into a durable run. An agent writes a program that
imports only `@thaodangspace/argos-sdk`, submits it with one CLI call (`argos run`), and exits.
A private local auto-daemon owns the run in SQLite, evaluates the frozen artifact through an
isolated helper, and dispatches worker calls to **herdr-core (`hc`)** terminals. A different agent
or a human can inspect the same run later with `argos status`, `argos wait`, `argos watch`,
`argos gates` and `argos decide`.

**Scope (approved 2026-12-24): `hc` is the only v2 backend.** Paseo and Rex ports are deferred, not
completed. There is no YAML playbook engine, web UI, schedule daemon, TUI, or v1 compatibility
layer in the v2 packages. v1 state (`~/.argos/argos.sqlite`, `token`, `serve.pid`, worktrees and
schedules) is never read, migrated, repaired, chmodded or deleted by v2; a v1 installation must be
drained or stopped separately. No release of these packages is authorized by this checkout.

## Requirements

- **Node.js `>=22.19.0`** (`package.json`, every workspace manifest, the version guard and the
  contracts share this floor).
- **macOS or Linux** (Windows is refused). Workflow compilation and evaluation run in an
  OS-confined helper: macOS uses a Seatbelt/sandbox-exec profile; Linux uses user/mount/PID/network
  namespaces plus a minimal chroot and seccomp process-creation filter. A C compiler and Node-API
  headers are needed at runtime for the shipped native monitor/lock addon. Unsupported hosts fail
  closed (`unsupported_platform`/`isolation_unavailable`); there is no unconfined fallback.
- **herdr-core (`hc`) 0.1.23** for real worker calls, with one deterministic or operator template
  installed. `hc` workers run with the operator's local authority; worker isolation is not provided.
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

The policy file must be a `0600` regular file inside a `0700` v2 home; a project cannot grant
itself roles, roots, targets, write access, approvals or limits. See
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
```

`run` returns `{runId, status}` after durable admission, not completion. Only `wait` returns the
terminal result; `status`, `ls`, `watch` and errors expose bounded operation/attempt/target/timing
projections, never source, inputs, prompts, schemas or results. Exit codes are `0` success, `1`
runtime/terminal failure, `2` usage/validation, `3` daemon/authentication and `4` client wait
timeout. The full command table, streaming/cursor reconnect rules and exit semantics are in
[`docs/v2-cli.md`](docs/v2-cli.md).

## How a run works

1. `argos run` reads the source once, resolves the caller's real `cwd`, and sends source, input
   and request ID over the authenticated private Unix socket to one auto-daemon per v2 home.
2. The daemon authorizes the real project and roles against the current operator policy, compiles
   and schema-extracts the source in the isolated helper, and commits the frozen artifact, input,
   versions, policy snapshot, run, root task, index entry, first event and request receipt in one
   pi-durable SQLite transaction. Identical request payloads replay the original run; changed
   payloads fail `request_conflict`.
3. The root task evaluates the frozen artifact deterministically against one authoritative
   effect history. Agent operations become durable worker attempts with stable launch identities;
   parallel branches have stable paths and input order; gates and sleeps persist absolute wake/decision
   state. A crash or restart resumes from committed history, replays settled results without
   relaunch, adopts a uniquely labelled hc terminal after a lost reply, or suspends explicitly
   (`launch_uncertain`, `adapter_missing`, `version_incompatible`, `policy_denied`, …).
4. Operator event streams are bounded separately from complete replay history; a slow watcher is
   detached rather than blocking commits. Complete private run data and receipts are retained for
   the run lifetime with no TTL, automatic purge or public deletion API.

## Operator policy and safety

- **hc only:** roles deserialize only with `"executor": "hc"` and canonical `hc/<template>`
  targets. Runtime target validation repeats the same rule before any external call.
- **Trusted workers only:** `workers.trust` is `"trusted"`; `write` is `"read-only"` or
  `"isolated-worktree"`. A Git worktree separates checkouts; it is not a sandbox. `hc` workers
  run with the operator's local authority, so only run trusted workflows.
- **Voluntary gates only:** mandatory human approval is refused because a shared local account
  and token cannot prove human identity.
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
HC_BIN=/path/to/hc npm run test:v2:hc  # opt-in real hc 0.1.23 smoke in a private temp root
```

`npm test` stays process-free. `npm run test:e2e` builds first and owns process/socket/kill tests;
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
| `packages/sdk` | `@thaodangspace/argos-sdk` | author SDK (`workflow`, restricted serializable `z`, `ctx.parallel`, `ctx.agent`, `ctx.gate`, `ctx.sleep`, typed errors); no Node/adapter/runtime imports |
| `packages/core` | `@thaodangspace/argos-core` | isolated evaluator assets/helper, policy/home, pi-durable v2 store and replay host, auto-daemon owner, RPC protocol/client, hc worker adapter and shared hc transport/catalog; exports only identity and five narrow v2 subpaths |
| `packages/cli` | `@thaodangspace/argos` | `argos` RPC/detached-client executable; the only `node:child_process` user is `src/v2/spawn.ts`; never opens SQLite or network sockets |

Architecture and invariants: [`docs/architecture.md`](docs/architecture.md) ·
[`AGENTS.md`](AGENTS.md). Product spec: [`docs/argos-v2.md`](docs/argos-v2.md). Security and
retention: [`docs/v2-security.md`](docs/v2-security.md). Policy: [`docs/v2-policy.md`](docs/v2-policy.md).
Clean start: [`docs/v2-clean-start.md`](docs/v2-clean-start.md). HC smoke:
[`docs/v2-hc-smoke.md`](docs/v2-hc-smoke.md).

## License

MIT — see [LICENSE](LICENSE).
