/**
 * Wire projections for the coordination item routes (spec 03 Phase 3 FR6).
 *
 * The projections publish only the explicit contract fields: internal observation/settlement
 * digests, dedupe keys, prompts, transcripts, and raw payloads never cross the wire. They live
 * outside `rpc/index.ts` beside `summary.ts`; the CLI bundle imports neither.
 */

import type {
  ItemDetail as WireItemDetail,
  ItemExplainResponse,
  ItemHistoryEvent,
  ItemHistoryResponse,
  InboxEntryView,
  ItemRecheckResponse,
} from "./contracts.js";
import type { Evaluation } from "../coordination/evaluate.js";
import type {
  ItemDetail as DomainItemDetail,
  ItemHistory as DomainItemHistory,
  ItemRecheckResult,
} from "../durable/coordination/shadow-discovery.js";
import type { AuditEntry, InboxEntry } from "../durable/coordination/documents.js";

export function toInboxEntryView(entry: InboxEntry): InboxEntryView {
  return {
    id: entry.id,
    itemId: entry.itemId,
    revision: entry.revision,
    ...(entry.epoch === undefined ? {} : { epoch: entry.epoch }),
    ...(entry.stageId === undefined ? {} : { stageId: entry.stageId }),
    reasonKey: entry.reasonKey,
    ...(entry.code === undefined ? {} : { code: entry.code }),
    ...(entry.scope === undefined ? {} : { scope: entry.scope }),
    ...(entry.note === undefined ? {} : { note: entry.note }),
    ...(entry.provenance === undefined ? {} : { provenance: entry.provenance }),
    openedAt: entry.openedAt,
    lastSeenAt: entry.lastSeenAt,
    status: entry.status,
    ...(entry.resolvedAt === undefined ? {} : { resolvedAt: entry.resolvedAt }),
  };
}

export function toItemExplain(evaluation: Evaluation): ItemExplainResponse {
  return {
    eligible: evaluation.eligible,
    observedVersion: evaluation.observedVersion,
    epoch: evaluation.epoch,
    policyHash: evaluation.policyHash,
    reasons: evaluation.reasons.map((reason) => ({ ...reason })),
  };
}

export function toItemDetail(detail: DomainItemDetail): WireItemDetail {
  return {
    item: detail.item,
    ...(detail.policy === undefined ? {} : { policy: detail.policy }),
    stages: detail.stages.map((stage) => ({
      stageId: stage.stageId,
      playbook: stage.playbook,
      provides: [...stage.provides],
      requires: [...stage.requires],
      resources: [...stage.resources],
      evaluation: toItemExplain(stage.evaluation),
    })),
    evidence: [...detail.evidence],
    claims: [...detail.claims],
    attempts: [...detail.attempts],
    operations: [...detail.operations],
    inbox: detail.inbox.map(toInboxEntryView),
  };
}

export function toItemHistoryEvent(entry: AuditEntry): ItemHistoryEvent {
  return {
    seq: entry.seq,
    at: entry.at,
    kind: entry.kind,
    ...(entry.revision === undefined ? {} : { revision: entry.revision }),
    ...(entry.epoch === undefined ? {} : { epoch: entry.epoch }),
    ...(entry.stageId === undefined ? {} : { stageId: entry.stageId }),
    ...(entry.attempt === undefined ? {} : { attempt: entry.attempt }),
    ...(entry.dispatchId === undefined ? {} : { dispatchId: entry.dispatchId }),
    ...(entry.runId === undefined ? {} : { runId: entry.runId }),
    ...(entry.claimId === undefined ? {} : { claimId: entry.claimId }),
    ...(entry.resourceKey === undefined ? {} : { resourceKey: entry.resourceKey }),
    ...(entry.operationId === undefined ? {} : { operationId: entry.operationId }),
    ...(entry.evidenceId === undefined ? {} : { evidenceId: entry.evidenceId }),
    ...(entry.observationId === undefined ? {} : { observationId: entry.observationId }),
    ...(entry.inboxId === undefined ? {} : { inboxId: entry.inboxId }),
    ...(entry.code === undefined ? {} : { code: entry.code }),
    ...(entry.detail === undefined ? {} : { detail: entry.detail }),
  };
}

export function toItemHistory(history: DomainItemHistory): ItemHistoryResponse {
  return {
    item: history.item,
    events: history.events.map(toItemHistoryEvent),
    truncated: history.truncated,
    pagesRetained: history.pagesRetained,
    droppedPages: history.droppedPages,
  };
}

export function toItemRecheck(result: ItemRecheckResult): ItemRecheckResponse {
  return {
    itemId: result.itemId,
    status: result.status,
    version: result.version,
    revision: result.revision,
    epoch: result.epoch,
    requestedAt: result.requestedAt,
    item: result.item,
  };
}
