# Coordination shadow — Phase 3 (spec 03 FR3/FR6; ADR 02 P1)

Date: 2026-12-16 · spec 03 Phase 3, **shadow only**. No live PR, cron, schedule, playbook,
daemon, or active-dispatch behavior was changed. The pre-existing dirty
`scripts/local-restart.sh` was left untouched. The 7-day live comparison evidence is explicitly
**pending**: this phase ships the operator configuration, strict read-only API/CLI, fixture-driven
shadow discovery and tests; it does not run a live VSee pilot.

## 1. Operator configuration (`off` default, `shadow` only)

`argos serve --coordination off|shadow` (env `ARGOS_COORDINATION`; flag wins; default `off`) passes
the mode into `ArgosHost.open({ coordination: { mode } })`. In `off` the host never reads the
coordination directory and starts nothing; existing schedule, gate, retry, and playbook behavior
is unchanged. No `active`/`drain` path exists.

`shadow` validates `$ARGOS_HOME/coordination/` before taking the pid file or opening SQLite:

```
$ARGOS_HOME/coordination/
  allowlist.json
  policies/<policy-id>.json|.yaml|.yml
  snapshot.json                   # trusted fixture snapshot (or discovery.snapshot)
```

`allowlist.json` is strict JSON; unknown keys are refused and relative paths may not escape the
directory:

```json
{
  "policies": [
    {
      "id": "shadow-pr-check-v1",
      "namespace": "shadow-pilot",
      "repo": "repo-alpha",
      "policyHash": "<sha256 of canonical normalized policy>",
      "file": "policies/shadow-pr-check-v1.json"
    }
  ],
  "discovery": {
    "scheduleId": "shadow-discovery",
    "snapshot": "snapshot.json"
  }
}
```

Each policy file is normalized with `parsePolicy` (strict keys, fixed absolute `cwd`, no template
or command fields); the loaded policy's `id`, `namespace`, `repo`, and normalized `policyHash`
(`sha256(canonicalJson(policy))`) must match the allowlist entry. Duplicate ids or namespace/repo
pairs are refused. Errors name paths/ids only, never policy values. The host never reads PR data
from the network: `shadow-fixture.ts` is the trusted host-side fixture snapshot reader only, kept
separate from any future writer/read adapter. There is **no fact-write API** for agents.

## 2. Shadow discovery and namespace isolation

`CoordinationRuntime` (`packages/core/src/durable/coordination/shadow-*.ts`):

- reads the fixture snapshot (strict schema): `items` are initial registrations in the policy's
  `namespace`/`policyHash`, `observations` go through the Phase 2 atomic reducer with id/payload
  dedupe and CAS; replay is a no-op; a stored item that has advanced through observations is not
  overwritten;
- evaluates every policy stage with the pure `evaluate()` and persists the prediction in one
  `argos.coordination.shadow` document keyed by policy id (`argos.coordination.shadow` family,
  strict hydration, fail closed); the selected prediction is recorded but **never dispatched**;
- creates no task, run, gate, claim, or dispatch intent, and never calls an executor;
- uses only the policy namespace (`shadow-pilot` in tests); other namespaces in the same store are
  untouched;
- when `discovery.scheduleId` matches an existing schedule's fire event (`started` or
  `skipped_overlap`, e.g. an old schedule with `overlap: skip`), runs discovery for that fire. The
  schedule's own playbook is whatever the operator configured; shadow discovery itself never
  launches a processing playbook or opens a gate.

**API failure is not an empty list.** A snapshot read failure or a fixture `result: "api_error"` is
returned with `status: "api_error"` and a stable `error.code` (`adapter_unavailable`, etc.),
persisted as an `api_error` shadow record, and recorded as `api_error` observations for existing
items (no evidence, no item closed/cancelled, no version/state reinterpretation beyond the
existing reducer's observation ledger). An `ok` snapshot with zero items is `status: "ok"` with
empty predictions/`itemsConsidered: 0`; tests pin the distinction.

## 3. Read-only operator API and CLI (FR6)

All routes require the existing loopback bearer token. A cookie-authenticated write (`recheck`)
also requires the same `Origin` host as `Host`, using the existing `cookieAuthAllowed` rule;
bearer requests keep the existing operator capability semantics. Bodies/queries are strict zod
schemas, and error bodies carry stable codes (`item_unknown` 404,
`coordination_conflict` 409 with `details.reason` in
`version_conflict|revision_conflict|epoch_conflict`, `invalid_request` 400). Responses never expose
observation/settlement digests, dedupe keys, policy `cwd`, prompts, transcripts, diffs, tokens, or
raw API responses.

| Route | Behavior |
|---|---|
| `GET /items[?state=<state>]` | items sorted by id; unknown query keys/state are 400 |
| `GET /items/:id` | item, policy summary, stage evaluations, evidence, claims, attempts, operations, inbox |
| `GET /items/:id/history` | item plus bounded audit events oldest first (`revision → epoch → stage → dispatch → run`) |
| `GET /items/:id/stages/:stage/explain` | exactly `{eligible, observedVersion, epoch, policyHash, reasons[]}` from fresh `evaluate()`; never a lease |
| `GET /inbox` | open inbox entries oldest first, projected without `dedupeKey` |
| `POST /items/:id/recheck` | strict `{version, revision, epoch}` CAS; records a no-op `recheck` observation only; stale input is 409 and writes nothing; never approval or evidence |

`argos item ls [--state <state>]`, `show <id>`, `history <id>`, `inbox`,
`explain <id> --stage <stage>`, `recheck <id> --version <n> --revision <rev> --epoch <n>` all
support `--json`; the CLI is an HTTP client of `argos serve` and never opens SQLite. Goldens live in
`packages/cli/test/golden/item-*.json`.

## 4. Comparison procedure (live 7-day evidence pending)

1. Keep the old workflow schedule unchanged (`overlap: skip`); register a shadow policy whose
   namespace is **not** the active namespace (`shadow-pilot`).
2. Point `discovery.snapshot` at the trusted snapshot fixture or future read-only adapter output;
   when `discovery.scheduleId` names the old discovery schedule, each fire (including
   `skipped_overlap`) records observations and predictions in the shadow namespace.
3. For at least 7 consecutive days, compare each shadow prediction (`all eligible/blocked + reasons`,
   `selected`) against the old workflow's recorded decision for the same fire instant. Explain
   every disagreement; a missed blocker is a safety failure.
4. Replay the committed rare fixtures (`packages/core/test/fixtures/coordination/shadow-*.json`:
   head H1→H2→H1 stale, CI revocation, API failure, A/B/C readiness) after any adapter change.
5. Shadow evidence is never promoted to active; switching to active/`drain` remains Phase 5/6 and
   requires its own approval. The 7-day live result is **not yet available** in this phase.

## 5. Verification

```sh
npx vitest run --project core packages/core/test/coordination packages/core/test/rpc/items.test.ts
npx vitest run --project cli packages/cli/test/item.test.ts
npm test
npm run typecheck
git diff --check
```

All pass in this phase. `docs/coordination-storage.md` remains the Phase 2 storage record.
