/**
 * TEST-ONLY dispatch + run commit spike (spec 03 Phase 2, FR4 / plan spike bullet).
 *
 * No production path calls this module. It proves that one `harness.commit()` can:
 * 1. re-read the coordination item index/doc, CAS version/epoch/revision and reject busy resources
 *    or an already-active dispatch without writing anything;
 * 2. acquire every canonical resource claim and write the dispatch intent;
 * 3. create the run task + mirror + history + run index through `RunStartPort.commitInTx`;
 * 4. write the durable two-way dispatch <-> run link and audit, all in the same transaction.
 *
 * `observe` is a fault-injection hook for the SQLite rollback test: throwing after `lock`, `task`,
 * `mirror`, `index`, or `link` must roll the entire commit back, leaving no task, run, claim, or
 * link. `port.resume()` runs only after the commit resolves.
 */

import type { Tx } from "@earendil-works/pi-durable";

import { ArgosError } from "../../errors.js";
import { RunDocFamily, RunsIndexDoc } from "../mirror.js";
import type { CommitRunOptions, PreparedRun, RunStartPort, StartedRun } from "../host-types.js";
import type { StageAttempt, Claim } from "../../coordination/model.js";
import {
  ClaimDocFamily,
  DispatchDocFamily,
  RunLinkDocFamily,
  canonicalizeResources,
  coordinationClaimId,
  coordinationDispatchId,
  hydrateClaimDoc,
  hydrateDispatchDoc,
  hydrateRunLinkDoc,
  resolveCanonicalResources,
  type CoordinationIndex,
  type RunLink,
} from "./documents.js";
import {
  appendAudit,
  readFamilyInTx,
  readIndexInTx,
  readItemDocInTx,
  writeFamilyInTx,
  writeIndexInTx,
} from "./persistence.js";
import { loadItemStateInTx, type CoordinationStore } from "./store.js";

export type DispatchCommitStage = "lock" | "task" | "mirror" | "index" | "link";

export interface DispatchCommitOptions {
  readonly store: CoordinationStore;
  readonly port: RunStartPort;
  readonly prepared: PreparedRun;
  readonly itemId: string;
  readonly epoch: number;
  readonly revision: string;
  readonly stageId: string;
  readonly attempt: number;
  readonly expectedVersion: number;
  readonly resources: readonly string[];
  readonly now: number;
  readonly dispatchId?: string;
  readonly irHash?: string;
  readonly policyHash?: string;
  readonly historyDetail?: string;
  /** Test-only fault injection; a throw rolls the whole commit back. */
  readonly observe?: (stage: DispatchCommitStage) => void;
}

export interface DispatchCommitResult {
  readonly status: "applied" | "duplicate" | "conflict";
  readonly code?: string;
  readonly dispatchId: string;
  readonly runId?: string;
  readonly taskId?: string;
  readonly link?: RunLink;
  readonly claimIds?: readonly string[];
  readonly resource?: string;
  readonly ownerDispatchId?: string;
  readonly dispatchState?: StageAttempt;
}

// ------------------------------------------------------------------ test fault injection

function instrumentDraftForMirror(draft: object, observe: (stage: DispatchCommitStage) => void): object {
  let notified = false;
  return new Proxy(draft, {
    set(target, property, value) {
      const result = Reflect.set(target, property, value, target);
      if (!notified && property === "record") {
        notified = true;
        observe("mirror");
      }
      return result;
    },
    get(target, property) {
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function instrumentDraftForRunIndex(draft: object, observe: (stage: DispatchCommitStage) => void): object {
  let notified = false;
  return new Proxy(draft, {
    get(target, property) {
      if (property === "ids") {
        const ids = Reflect.get(target, property, target);
        if (!Array.isArray(ids)) return ids;
        return new Proxy(ids, {
          get(arrayTarget, arrayProperty) {
            if (arrayProperty === "push") {
              return (...args: unknown[]) => {
                const result = Array.prototype.push.apply(arrayTarget, args);
                if (!notified) {
                  notified = true;
                  observe("index");
                }
                return result;
              };
            }
            const value = Reflect.get(arrayTarget, arrayProperty, arrayTarget);
            return typeof value === "function" ? value.bind(arrayTarget) : value;
          },
        });
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
    set(target, property, value) {
      return Reflect.set(target, property, value, target);
    },
  });
}

function instrumentTx(tx: Tx, observe: (stage: DispatchCommitStage) => void): Tx {
  const wrappedDoc = async (...args: unknown[]) => {
    const doc = tx.doc as unknown as (...docArgs: unknown[]) => Promise<object>;
    const draft = await doc.apply(tx, args);
    const token = args[0];
    if (token === RunDocFamily) return instrumentDraftForMirror(draft, observe);
    if (token === RunsIndexDoc) return instrumentDraftForRunIndex(draft, observe);
    return draft;
  };
  return new Proxy(tx, {
    get(target, property) {
      if (property === "doc") return wrappedDoc;
      if (property === "createTask") {
        const createTask = target.createTask as unknown as (...args: unknown[]) => Promise<unknown>;
        return async (...args: unknown[]) => {
          const result = await createTask.apply(target, args);
          observe("task");
          return result;
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

// ------------------------------------------------------------------ commitments

function writeClaimInTx(
  tx: Tx,
  index: CoordinationIndex,
  claim: Claim,
): Promise<void> {
  return writeFamilyInTx(tx, ClaimDocFamily, claim.id, claim).then(() => {
    if (!index.claimIds.includes(claim.id)) {
      index.claimIds.push(claim.id);
      index.claimIds.sort();
    }
    const byItem = index.claimsByItem[claim.itemId] ?? [];
    if (!byItem.includes(claim.id)) {
      byItem.push(claim.id);
      byItem.sort();
    }
    index.claimsByItem[claim.itemId] = byItem;
    const byResource = index.claimIdsByResource[claim.resourceKey] ?? [];
    if (!byResource.includes(claim.id)) {
      byResource.push(claim.id);
      byResource.sort();
    }
    index.claimIdsByResource[claim.resourceKey] = byResource;
    index.activeClaimsByResource[claim.resourceKey] = claim.id;
  });
}

export async function commitDispatchAndRun(
  options: DispatchCommitOptions,
): Promise<DispatchCommitResult> {
  const { store, port, prepared, now } = options;
  const dispatchId =
    options.dispatchId ?? coordinationDispatchId(options.itemId, options.epoch, options.stageId, options.attempt);

  const root = await port.root();

  const result = await store.harness.commit(async (tx): Promise<DispatchCommitResult> => {
    const index = await readIndexInTx(tx);
    const loaded = await loadItemStateInTx(tx, index, options.itemId);
    if (loaded === undefined) return { status: "conflict", code: "item_unknown", dispatchId };
    const item = loaded.state.item;

    if (item.version !== options.expectedVersion) {
      return { status: "conflict", code: "version_conflict", dispatchId };
    }
    if (item.epoch !== options.epoch) {
      return { status: "conflict", code: "epoch_conflict", dispatchId };
    }
    if (item.revision !== options.revision) {
      return { status: "conflict", code: "revision_conflict", dispatchId };
    }
    if (item.state === "done" || item.state === "failed" || item.state === "cancelled") {
      return { status: "conflict", code: "item_terminal", dispatchId };
    }

    if (index.dispatchIds.includes(dispatchId)) {
      const existing = await readFamilyInTx(tx, DispatchDocFamily, dispatchId, hydrateDispatchDoc);
      if (
        existing.itemId !== options.itemId ||
        existing.epoch !== options.epoch ||
        existing.stageId !== options.stageId ||
        existing.attempt !== options.attempt
      ) {
        return { status: "conflict", code: "dispatch_conflict", dispatchId, dispatchState: existing };
      }
      const linkedRunId = existing.runId ?? index.dispatchToRun[dispatchId];
      if (linkedRunId !== undefined) {
        const link = await readFamilyInTx(tx, RunLinkDocFamily, linkedRunId, hydrateRunLinkDoc);
        return {
          status: "duplicate",
          dispatchId,
          runId: linkedRunId,
          ...(link.taskId === undefined ? {} : { taskId: link.taskId }),
          link,
          dispatchState: existing,
        };
      }
      return { status: "conflict", code: "dispatch_incomplete", dispatchId, dispatchState: existing };
    }

    const activeAttempt = loaded.state.attempts.find(
      (attempt) =>
        attempt.dispatchId !== dispatchId &&
        (attempt.status === "active" || attempt.status === "stale"),
    );
    if (activeAttempt !== undefined) {
      return {
        status: "conflict",
        code: "dispatch_active",
        dispatchId,
        dispatchState: activeAttempt,
      };
    }
    if (item.state === "running") {
      return { status: "conflict", code: "dispatch_active", dispatchId };
    }

    const preparedRunId = prepared.runId;
    if (index.runToDispatch[preparedRunId] !== undefined) {
      return { status: "conflict", code: "run_conflict", dispatchId };
    }

    const canonicalKeys = canonicalizeResources(
      [`item:${options.itemId}`, ...options.resources],
      index.resourceAliases,
    );
    const claimsToCreate: Claim[] = [];
    for (const canonical of canonicalKeys) {
      const activeId = index.activeClaimsByResource[canonical];
      if (activeId !== undefined) {
        const active = await readFamilyInTx(tx, ClaimDocFamily, activeId, hydrateClaimDoc);
        if (active.status !== "released") {
          return {
            status: "conflict",
            code: "resource_busy",
            dispatchId,
            resource: canonical,
            ownerDispatchId: active.ownerDispatchId,
          };
        }
      }
      const claimId = coordinationClaimId(dispatchId, canonical);
      if (index.claimIds.includes(claimId)) {
        return { status: "conflict", code: "claim_conflict", dispatchId, resource: canonical };
      }
      const original = options.resources.find((declared) =>
        resolveCanonicalResources(declared, index.resourceAliases).includes(canonical),
      );
      claimsToCreate.push({
        id: claimId,
        resourceKey: canonical,
        ...(original === undefined || original === canonical ? {} : { aliasesUsed: [original] }),
        ownerDispatchId: dispatchId,
        status: "held",
        itemId: options.itemId,
        stageId: options.stageId,
        epoch: options.epoch,
        acquiredAt: now,
      });
    }

    // ---- lock stage: every canonical resource claim and the dispatch intent
    for (const claim of claimsToCreate) {
      await writeClaimInTx(tx, index, claim);
    }
    const intent: StageAttempt = {
      itemId: options.itemId,
      epoch: options.epoch,
      revision: options.revision,
      stageId: options.stageId,
      attempt: options.attempt,
      dispatchId,
      irHash: options.irHash ?? prepared.record.playbookHash,
      status: "active",
      startedAt: now,
    };
    await writeFamilyInTx(tx, DispatchDocFamily, dispatchId, intent);
    if (!index.dispatchIds.includes(dispatchId)) {
      index.dispatchIds.push(dispatchId);
      index.dispatchIds.sort();
    }
    const byItem = index.dispatchesByItem[options.itemId] ?? [];
    if (!byItem.includes(dispatchId)) {
      byItem.push(dispatchId);
      byItem.sort();
    }
    index.dispatchesByItem[options.itemId] = byItem;
    options.observe?.("lock");

    // ---- task + mirror + history + run index + idempotency receipt through the host port
    const commitTx = options.observe === undefined ? tx : instrumentTx(tx, options.observe);
    const commitOptions: CommitRunOptions = {
      historyDetail: options.historyDetail ?? prepared.record.ir.id,
    };
    const started: StartedRun = await port.commitInTx(commitTx, prepared, root, commitOptions);

    const existingOwner = index.runToDispatch[started.runId];
    if (existingOwner !== undefined && existingOwner !== dispatchId) {
      throw new ArgosError(
        "invalid_request",
        `coordination run ${JSON.stringify(started.runId)} is already linked to another dispatch`,
      );
    }

    // ---- link stage: two-way dispatch <-> run link, updated dispatch and audit
    const link: RunLink = {
      runId: started.runId,
      dispatchId,
      itemId: options.itemId,
      epoch: options.epoch,
      revision: options.revision,
      stageId: options.stageId,
      attempt: options.attempt,
      irHash: intent.irHash as string,
      taskId: started.taskId,
      createdAt: now,
      ...(options.policyHash === undefined ? {} : { policyHash: options.policyHash }),
    };
    await writeFamilyInTx(tx, RunLinkDocFamily, started.runId, link);
    const linkedIntent: StageAttempt = {
      ...intent,
      runId: started.runId,
      ...(intent.irHash === undefined ? {} : { irHash: intent.irHash }),
    };
    await writeFamilyInTx(tx, DispatchDocFamily, dispatchId, linkedIntent);
    index.dispatchToRun[dispatchId] = started.runId;
    index.runToDispatch[started.runId] = dispatchId;

    await appendAudit(tx, index, [
      ...claimsToCreate.map((claim) => ({
        at: now,
        kind: "claim_acquired",
        itemId: options.itemId,
        revision: options.revision,
        epoch: options.epoch,
        stageId: options.stageId,
        dispatchId,
        claimId: claim.id,
        resourceKey: claim.resourceKey,
      })),
      {
        at: now,
        kind: "dispatch_committed",
        itemId: options.itemId,
        revision: options.revision,
        epoch: options.epoch,
        stageId: options.stageId,
        attempt: options.attempt,
        dispatchId,
        runId: started.runId,
      },
    ]);
    options.observe?.("link");
    await writeIndexInTx(tx, index);

    return {
      status: "applied",
      dispatchId,
      runId: started.runId,
      taskId: started.taskId,
      link,
      claimIds: claimsToCreate.map((claim) => claim.id),
      dispatchState: linkedIntent,
    };
  }, store.context);

  if (result.status === "applied") {
    port.resume();
  }
  return result;
}
