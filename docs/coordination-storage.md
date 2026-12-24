# Coordination storage — Phase 2 spike results

Date: 2026-12-16 · spec 03 Phase 2 (FR1–FR4) · internal only (`packages/core/src/durable/coordination/`).
No CLI, RPC, schedule, playbook, or live dispatch behavior was enabled or changed. The pre-existing
dirty `scripts/local-restart.sh` was left untouched.

## 1. Document families and indexes

All values are complete strong-JSON documents (`checkpointWhen: () => true`), keyed by their durable id
and hydrated through strict zod schemas. A corrupt or unknown-key stored value fails closed with
`invalid_request`; an indexed row that is missing also fails closed. Reads use only the index roster —
no task scans and no SQL against pi-durable tables.

| Kind | Key | Content |
|---|---|---|
| `argos.coordination.index` | singleton | item/evidence/dispatch/run/claim/operation/inbox ids, global canonical resource claims, reverse dependencies, resource aliases, audit page roster |
| `argos.coordination.item` | itemId | `WorkItem`, observation/settlement payload digests, retry usage, updatedAt |
| `argos.coordination.evidence` | evidenceId | `Evidence` (reference/provenance included) |
| `argos.coordination.dispatch` | dispatchId | `StageAttempt` dispatch intent/state and its `runId` link |
| `argos.coordination.run` | runId | durable `RunLink` (`dispatchId`, `itemId`, `epoch`, revision, stage/attempt, IR hash, taskId, timestamps) |
| `argos.coordination.claim` | claimId | global canonical-resource `Claim` (`held`/`quarantined`/`released` kept for provenance) |
| `argos.coordination.operation` | operationId | `Operation` with `(itemId, revision, action, target)` key and `planned`/`confirmed`/`unknown` status |
| `argos.coordination.inbox` | dedupe id | durable inbox entry keyed by `sha256(canonical([itemId, revision, reasonKey]))` |
| `argos.coordination.audit` | page number | paged bounded `AuditEntry` page |

Indexes are maintained in the same commit as their documents: items, evidence by item, dispatches by
item, dispatch ↔ run (both directions), claims by item/global canonical resource/history, operations by
item/key digest, inbox by item/dedupe digest, reverse dependency edges (`target item -> dependents`),
and resource aliases. Claim ownership is whole-home, never per schedule or namespace; alias resolution
maps to every canonical match sorted (same rule as `evaluate`, conservative when ambiguous).

## 2. Atomic mutation contract

`CoordinationStore` (`store.ts`) exposes strict internal mutations; each runs in **one**
`harness.commit()` and writes nothing on a conflict:

- `registerItem`, `applyObservation`, `applySettlement`, `setDependencies`
- `recordInbox`, `resolveInbox`
- `setResourceAliases`, `acquireClaims`, `quarantineClaim`, `releaseClaim`
- `recordOperation`, `setOperationStatus`

`applyObservation` / `applySettlement` check the event id against the stored payload digest (excluding
the CAS envelope `expectedVersion`) **before** CAS; same id + same payload is a duplicate no-op, same id
+ different payload is a conflict. CAS `expectedVersion`, epoch and revision are re-checked; a stale
epoch/revision records the digest without producing evidence. Head changes mark the item's old-epoch
evidence/attempts stale; negative observations revoke direct and transitively derived evidence.
Dependency mutations reject duplicate edges and cycles even when the target item did not exist when the
forward edge was written (including cycles closed by a later `registerItem`), and update the reverse
dependency index atomically.

Claim acquisition resolves every requested resource to canonical keys, checks all of them first, and
then acquires all claims or none. A quarantined claim cannot be released without
`confirmedStopped: true` (`writer_unknown` otherwise); release removes the active resource pointer while
keeping the claim document/history. Terminal settlements do not automatically release claims.

Defaults and bounds: audit page size **16**, retained pages **4** (at most **64** entries; older pages
are retired and counted in `droppedPages`); a single audit read returns at most **64** entries newest
first with `beforeSeq` pagination. Audit trimming never touches item blockers, claims, unknown
operations, evidence provenance, or dispatches. Inbox rediscovery updates only `lastSeenAt` and keeps
the first id/openedAt.

## 3. SQLite transaction spike (`RunStartPort.commitInTx`)

`dispatch.ts` is a **TEST-ONLY** spike helper (not exported from `@thaodangspace/argos-core/durable`).
One commit performs: item/CAS/epoch/revision read → active-dispatch and all-resource checks → acquire
all claims + write dispatch intent → `RunStartPort.commitInTx` (task + mirror + history + run index +
idempotency receipt) → write two-way dispatch ↔ run link + audit. `port.resume()` runs only after the
commit resolves. Replaying the same dispatch id returns the existing link and never creates another
task.

Verified in `packages/core/test/durable/coordination/dispatch-spike.test.ts` against a real temporary
SQLite host:

- **Fail after every stage:** injecting a throw after `lock`, `task`, `mirror`, `index`, and `link`
  rolled the whole commit back each time. Reopening the same file found 0 tasks, 0 runs, 0 claims,
  0 dispatch docs, 0 links, no claim/dispatch audit entries, and **0 executor launches** — no
  precommit launch.
- **Race — shared canonical resource:** two concurrent dispatch commits on different items requesting
  `repo:shared-checkout` produced exactly one applied and one `resource_busy` refusal; one task/run,
  one link, two claims (item + shared resource), no partial claims or task from the loser.
- **Race — same dispatch id:** two concurrent commits with the same dispatch id produced one applied
  and one duplicate; both returned the same run/task id, with one task, one link, and one dispatch row.
- **No precommit launch:** the `observe` callback sees zero `launch()` calls at every stage; the single
  launch happens after commit + `resume()`.
- **Reopen past receipt TTL:** after commit, close and reopen with the clock 25 h later (past the 24 h
  `clientRequestId` receipt TTL). A fresh `prepare` with the same `clientRequestId` returns a *new*
  prepared run, while `getRunLinkByDispatch(dispatchId)` and the index still resolve the original
  run/task/id. The durable dispatch/run link is therefore independent of the HTTP receipt TTL.

`npx vitest run --project core packages/core/test/durable/coordination` runs the store suite on both
`MemoryStorage` and file-backed SQLite (`storage=memory` / `storage=sqlite`) and the SQLite spike:
27 tests passed. `npm run typecheck` passed. `git diff --check` passed.

## 4. Lost-reply detection, index cost, and pilot bounds

- **Lost reply detection:** the stable dispatch id is deterministic from item/epoch/stage/attempt
  (`coordinationDispatchId`), and the dispatch document plus `dispatchToRun`/`runToDispatch` index point
  at the run. A retry reads the index by dispatch id (never a task scan) and checks the durable
  `RunLink`, not the `clientRequestId` receipt. Replay after a lost reply returns the existing
  run/task link; if a dispatch exists without a link (corruption/incomplete), the store refuses
  (`dispatch_incomplete`) instead of launching a second run.
- **Index cost:** every mutation reads/writes the one coordination index singleton and only the
  item-scoped documents its index lists (item, evidence ids, dispatch ids, claim ids, operation ids)
  plus the documents it changes. Reads are index-first point reads (`harness.snapshot` per listed id),
  never scans. Dependency cycle checks load indexed item documents that the traversal needs (bounded by
  the pilot item count); global resource claim checks read one claim document per requested canonical
  resource. Audit reads walk at most 4 pages of 16 entries.
- **Pilot bounds:** audit is bounded at 64 live entries (4 × 16); item record carries caps from Phase 1
  (`MAX_BLOCKERS=64`, `MAX_DEPENDENCIES=64`, etc.); policy defaults remain `pilot=1`, `repo=1` active
  writer and retry budget 0. Active dispatch remains **disabled**: this phase proves only the storage
  and transaction primitives and adds no public route/CLI/registration. Active requires Phase 4's
  bypass guards and Phase 5's reconciliation/crash tests; if later live phases cannot prove atomicity
  for a writer, keep `off`/`shadow` and do not enable active.

## 5. APIs and module map

- `documents.ts`: document family tokens, strict zod schemas/hydrators (`hydrate*Doc`), key/dedupe/id
  helpers, alias resolution, JSON draft helpers.
- `persistence.ts`: index/family read-write helpers (`readIndexInTx`, `writeIndexInTx`,
  `readFamilyInTx`, `writeFamilyInTx`, `appendAudit`, `readAuditEntries`) and fail-closed snapshot
  readers.
- `store.ts`: `CoordinationStore` reads/mutations and result codes (`applied`, `duplicate`, `conflict`,
  `noop`, `stale`; stable `code` strings such as `version_conflict`, `epoch_conflict`,
  `observation_conflict`, `dependency_cycle`, `resource_busy`, `writer_unknown`, `item_unknown`).
- `dispatch.ts`: test-only `commitDispatchAndRun` over `RunStartPort.commitInTx` plus fault-injection
  hook `observe(stage)`.
- `index.ts`: internal barrel, not exported from the durable package subpath.

No files outside `packages/core/src/durable/coordination/`, `packages/core/test/durable/coordination/`,
and this document were added or modified.
