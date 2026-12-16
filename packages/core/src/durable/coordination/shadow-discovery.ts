/**
 * Phase 3 shadow coordination runtime (spec 03 FR3/FR6; ADR 02 P1).
 *
 * `CoordinationRuntime` wraps the Phase 2 `CoordinationStore` and adds the read-only operator
 * surface plus shadow discovery. `shadow` reads the trusted fixture snapshot from the operator
 * home, registers/updates items in the policy namespace through the store's atomic reducer,
 * evaluates every stage, and records the prediction in an `argos.coordination.shadow` document
 * keyed by policy id. It never creates a task, run, gate, claim, or dispatch intent and has no
 * fact-write route.
 *
 * An API/snapshot failure returns a typed `api_error` result and records an `api_error`
 * observation for existing items without producing evidence or closing the item, so an outage is
 * never confused with an empty list. `explain` is the pure `evaluate()` over a fresh store
 * snapshot; `recheck` only applies the reducer's no-op `recheck` observation (CAS, 409 on
 * conflict, no approval, no evidence).
 */

import { ArgosError } from "../../errors.js";
import { canonicalJson } from "../../playbook/hash.js";
import {
  DEFAULT_PILOT_CAPACITY,
  DEFAULT_REPO_CAPACITY,
  type Blocker,
  type Claim,
  type Evidence,
  type Operation,
  type StageAttempt,
  type WorkItem,
  type WorkItemState,
} from "../../coordination/model.js";
import {
  evaluate,
  selectNextCandidate,
  type CoordinationSnapshot,
  type Evaluation,
  type ReadinessCandidate,
} from "../../coordination/evaluate.js";
import type { Policy } from "../../coordination/policy.js";
import type { Clock } from "../context.js";
import {
  AUDIT_READ_LIMIT,
  sha256Text,
  type AuditEntry,
  type InboxEntry,
} from "./documents.js";
import { readFamilySnapshot, writeFamilyInTx } from "./persistence.js";
import {
  FixtureShadowSnapshotReader,
  type ShadowFixtureSnapshot,
  type ShadowSnapshotReader,
} from "./shadow-fixture.js";
import {
  hydrateShadowRecord,
  ShadowRecordDocFamily,
  SHADOW_RECORD_SCHEMA_VERSION,
  type ShadowEvaluation,
  type ShadowPrediction,
  type ShadowRecord,
  type ShadowSelection,
} from "./shadow-record.js";
import type {
  CoordinationDiscoveryConfig,
  LoadedCoordinationConfig,
  LoadedCoordinationPolicy,
} from "./shadow-config.js";
import type { CoordinationStore } from "./store.js";

// ------------------------------------------------------------------ public domain shapes

export interface ItemPolicySummary {
  readonly id: string;
  readonly namespace: string;
  readonly repo: string;
  readonly goal: string;
}

export interface ItemStageDetail {
  readonly stageId: string;
  readonly playbook: string;
  readonly provides: readonly string[];
  readonly requires: readonly string[];
  readonly resources: readonly string[];
  readonly evaluation: Evaluation;
}

export interface ItemDetail {
  readonly item: WorkItem;
  readonly policy?: ItemPolicySummary;
  readonly stages: readonly ItemStageDetail[];
  readonly evidence: readonly Evidence[];
  readonly claims: readonly Claim[];
  readonly attempts: readonly StageAttempt[];
  readonly operations: readonly Operation[];
  readonly inbox: readonly InboxEntry[];
}

export interface ItemHistory {
  readonly item: WorkItem;
  readonly events: readonly AuditEntry[];
  readonly truncated: boolean;
  readonly pagesRetained: number;
  readonly droppedPages: number;
}

export interface ItemRecheckInput {
  readonly version: number;
  readonly revision: string;
  readonly epoch: number;
}

export interface ItemRecheckResult {
  readonly itemId: string;
  readonly status: "requested" | "duplicate";
  readonly version: number;
  readonly revision: string;
  readonly epoch: number;
  readonly requestedAt: number;
  readonly item: WorkItem;
}

export interface ShadowDiscoveryResult {
  readonly status: "ok" | "api_error" | "disabled";
  readonly policyId?: string;
  readonly policyHash?: string;
  readonly namespace?: string;
  readonly observedAt?: number;
  readonly itemsConsidered: number;
  readonly observationsApplied: number;
  readonly predictions: readonly ShadowPrediction[];
  readonly selected?: ShadowSelection;
  readonly error?: { readonly code: string; readonly message?: string | undefined };
}

export interface CoordinationRuntimeOptions {
  readonly store: CoordinationStore;
  readonly clock: Clock;
  readonly config: LoadedCoordinationConfig;
  readonly reader?: ShadowSnapshotReader;
}

function safeError(
  code: string,
  message?: string,
): { readonly code: string; readonly message?: string | undefined } {
  const bounded = message === undefined ? undefined : message.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 256);
  return { code, ...(bounded === undefined ? {} : { message: bounded }) };
}

function conflict(itemId: string, reason: string): ArgosError {
  return new ArgosError(
    "coordination_conflict",
    `coordination item ${JSON.stringify(itemId)}: ${reason}`,
    { reason },
  );
}

function sortById<T extends { readonly id: string }>(entries: readonly T[]): T[] {
  return [...entries].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}

function sortByDispatch<T extends { readonly dispatchId: string }>(entries: readonly T[]): T[] {
  return [...entries].sort((left, right) =>
    left.dispatchId < right.dispatchId ? -1 : left.dispatchId > right.dispatchId ? 1 : 0,
  );
}

function sortInbox(entries: readonly InboxEntry[]): InboxEntry[] {
  return [...entries].sort(
    (left, right) =>
      left.openedAt - right.openedAt ||
      (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
  );
}

// ------------------------------------------------------------------ runtime

export class CoordinationRuntime {
  readonly mode: LoadedCoordinationConfig["mode"];
  readonly config: LoadedCoordinationConfig;
  readonly store: CoordinationStore;
  readonly clock: Clock;
  readonly #reader: ShadowSnapshotReader;
  #pending: Promise<void> = Promise.resolve();

  constructor(options: CoordinationRuntimeOptions) {
    this.store = options.store;
    this.clock = options.clock;
    this.config = options.config;
    this.mode = options.config.mode;
    this.#reader = options.reader ?? new FixtureShadowSnapshotReader();
  }

  get discovery(): CoordinationDiscoveryConfig | undefined {
    return this.config.discovery;
  }

  /** Wait for any queue already accepted (used by `ArgosHost.close()`). */
  async flush(): Promise<void> {
    await this.#pending;
  }

  async runDiscovery(policyId?: string): Promise<readonly ShadowDiscoveryResult[]> {
    if (this.mode !== "shadow" || this.config.policies.length === 0) {
      return [
        {
          status: "disabled",
          itemsConsidered: 0,
          observationsApplied: 0,
          predictions: [],
        },
      ];
    }
    const policies =
      policyId === undefined
        ? [...this.config.policies]
        : this.config.policies.filter((entry) => entry.id === policyId);
    if (policyId !== undefined && policies.length === 0) {
      throw new ArgosError(
        "invalid_request",
        `unknown coordination policy ${JSON.stringify(policyId)}`,
      );
    }
    return this.#enqueue(async () => {
      const results: ShadowDiscoveryResult[] = [];
      for (const entry of policies) results.push(await this.#discoverPolicy(entry));
      return results;
    });
  }

  async getShadowRecord(policyId: string): Promise<ShadowRecord | undefined> {
    const value = await readFamilySnapshot(
      this.store.harness,
      this.store.context,
      ShadowRecordDocFamily,
      policyId,
      hydrateShadowRecord,
    );
    return value;
  }

  // ---------------------------------------------------------------- reads

  async listItems(query: { readonly state?: WorkItemState | undefined } = {}): Promise<WorkItem[]> {
    const items = (await this.store.listItems()).filter(
      (item) => this.#policyForItem(item) !== undefined,
    );
    return query.state === undefined
      ? items
      : items.filter((item) => item.state === query.state);
  }

  async getItemDetail(itemId: string, now: number): Promise<ItemDetail | undefined> {
    const state = await this.store.readItemState(itemId);
    if (state === undefined) return undefined;
    const entry = this.#policyForItem(state.item);
    if (entry === undefined) return undefined;
    const policy = entry.policy;
    const stages: ItemStageDetail[] = [];
    const snapshot = await this.#buildSnapshot(policy);
    for (const stage of policy.stages) {
      stages.push({
        stageId: stage.id,
        playbook: stage.playbook,
        provides: [...stage.provides],
        requires: [...(stage.requires ?? [])],
        resources: [...(stage.resources ?? [])],
        evaluation: evaluate(state.item, stage.id, snapshot, now),
      });
    }
    const inbox = sortInbox(await this.store.listInbox(itemId));
    const sortedEvidence = sortById(state.evidence);
    const sortedClaims = sortById(state.claims);
    const sortedOperations = sortById(state.operations);
    const sortedAttempts = sortByDispatch(state.attempts);
    return {
      item: state.item,
      policy: {
        id: entry.policy.id,
        namespace: entry.policy.namespace,
        repo: entry.policy.repo,
        goal: entry.policy.goal,
      },
      stages,
      evidence: sortedEvidence,
      claims: sortedClaims,
      attempts: sortedAttempts,
      operations: sortedOperations,
      inbox,
    };
  }

  async getItemHistory(itemId: string): Promise<ItemHistory | undefined> {
    const item = await this.store.getItem(itemId);
    if (item === undefined || this.#policyForItem(item) === undefined) return undefined;
    const audit = await this.store.readAudit({ limit: AUDIT_READ_LIMIT });
    const events = [...audit.entries]
      .reverse()
      .filter((entry) => entry.itemId === itemId);
    return {
      item,
      events,
      truncated: audit.truncated,
      pagesRetained: audit.pagesRetained,
      droppedPages: audit.droppedPages,
    };
  }

  async listInbox(): Promise<InboxEntry[]> {
    const entries = await this.store.listInbox();
    if (entries.length === 0) return [];
    const items = await this.store.listItems();
    const visible = new Set(
      items.filter((item) => this.#policyForItem(item) !== undefined).map((item) => item.id),
    );
    return sortInbox(
      entries.filter((entry) => entry.status === "open" && visible.has(entry.itemId)),
    );
  }

  async explainStage(itemId: string, stageId: string, now: number): Promise<Evaluation> {
    const item = await this.store.getItem(itemId);
    const entry = item === undefined ? undefined : this.#policyForItem(item);
    if (item === undefined || entry === undefined) {
      throw new ArgosError("item_unknown", `unknown coordination item ${JSON.stringify(itemId)}`);
    }
    const snapshot = await this.#buildSnapshot(entry.policy);
    return evaluate(item, stageId, snapshot, now);
  }

  async recheckItem(
    itemId: string,
    input: ItemRecheckInput,
    now: number,
  ): Promise<ItemRecheckResult> {
    const current = await this.store.getItem(itemId);
    if (current === undefined || this.#policyForItem(current) === undefined) {
      throw new ArgosError("item_unknown", `unknown coordination item ${JSON.stringify(itemId)}`);
    }
    if (current.version !== input.version) throw conflict(itemId, "version_conflict");
    if (current.revision !== input.revision) throw conflict(itemId, "revision_conflict");
    if (current.epoch !== input.epoch) throw conflict(itemId, "epoch_conflict");

    const observationId = `recheck-${sha256Text(
      canonicalJson([itemId, input.version, input.revision, input.epoch, now]),
    ).slice(0, 32)}`;
    const result = await this.store.applyObservation(
      {
        id: observationId,
        itemId,
        epoch: input.epoch,
        revision: input.revision,
        kind: "recheck",
        observedAt: now,
        expectedVersion: input.version,
      },
      now,
    );
    if (result.status === "conflict") {
      if (result.code === "item_unknown") {
        throw new ArgosError("item_unknown", `unknown coordination item ${JSON.stringify(itemId)}`);
      }
      throw conflict(itemId, result.code ?? "version_conflict");
    }
    const item = result.item ?? current;
    return {
      itemId,
      status: result.status === "duplicate" ? "duplicate" : "requested",
      version: input.version,
      revision: input.revision,
      epoch: input.epoch,
      requestedAt: now,
      item,
    };
  }

  // ---------------------------------------------------------------- internals

  #enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = this.#pending.then(work, work);
    this.#pending = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  #policyForItem(item: WorkItem): LoadedCoordinationPolicy | undefined {
    return this.config.policies.find(
      (entry) =>
        entry.hash === item.policyHash &&
        entry.namespace === item.namespace,
    );
  }

  async #buildSnapshot(policy: Policy): Promise<CoordinationSnapshot> {
    const index = await this.store.index();
    const items = await this.store.listItems();
    const itemsById: Record<string, WorkItem> = {};
    const evidence: Evidence[] = [];
    const claims: Claim[] = [];
    const attempts: StageAttempt[] = [];
    const operations: Operation[] = [];
    const blockers: Blocker[] = [];
    const policyHash = this.#policyHash(policy);
    const seen = { evidence: new Set<string>(), claims: new Set<string>(), attempts: new Set<string>(), operations: new Set<string>() };
    for (const item of items) {
      itemsById[item.id] = item;
      if (item.namespace === policy.namespace && item.policyHash === policyHash) {
        for (const blocker of item.blockers ?? []) {
          if (blocker.scope !== "item" || blocker.code === "human_required") {
            blockers.push(blocker);
          }
        }
      }
      const state = await this.store.readItemState(item.id);
      if (state === undefined) continue;
      for (const entry of state.evidence) {
        if (!seen.evidence.has(entry.id)) {
          seen.evidence.add(entry.id);
          evidence.push(entry);
        }
      }
      for (const entry of state.claims) {
        if (!seen.claims.has(entry.id)) {
          seen.claims.add(entry.id);
          claims.push(entry);
        }
      }
      for (const entry of state.attempts) {
        if (!seen.attempts.has(entry.dispatchId)) {
          seen.attempts.add(entry.dispatchId);
          attempts.push(entry);
        }
      }
      for (const entry of state.operations) {
        if (!seen.operations.has(entry.id)) {
          seen.operations.add(entry.id);
          operations.push(entry);
        }
      }
    }
    const active = attempts.filter(
      (entry) => entry.status === "active" || entry.status === "stale",
    ).length;
    return {
      policy,
      items: itemsById,
      evidence,
      claims,
      blockers,
      attempts,
      operations,
      resourceAliases: index.resourceAliases,
      capacity: {
        pilot: {
          limit: policy.limits?.pilot ?? DEFAULT_PILOT_CAPACITY,
          active,
        },
        repo: {
          limit: policy.limits?.repo ?? DEFAULT_REPO_CAPACITY,
          active,
        },
      },
    };
  }

  #predict(
    policy: Policy,
    snapshot: CoordinationSnapshot,
    now: number,
  ): { predictions: ShadowPrediction[]; selected?: ShadowSelection } {
    const predictions: ShadowPrediction[] = [];
    const candidates: ReadinessCandidate[] = [];
    const items = Object.values(snapshot.items)
      .filter(
        (item) => item.namespace === policy.namespace && item.policyHash === this.#policyHash(policy),
      )
      .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
    for (const item of items) {
      for (const stage of policy.stages) {
        const evaluation = evaluate(item, stage.id, snapshot, now);
        predictions.push({
          itemId: item.id,
          stageId: stage.id,
          evaluation: evaluation as ShadowEvaluation,
        });
        candidates.push({
          item,
          stageId: stage.id,
          readySince: item.readySince ?? 0,
        });
      }
    }
    const selected = selectNextCandidate(candidates, snapshot, now);
    return {
      predictions,
      ...(selected === null
        ? {}
        : { selected: { itemId: selected.candidate.item.id, stageId: selected.candidate.stageId } }),
    };
  }

  #policyHash(policy: Policy): string {
    const entry = this.config.policies.find((candidate) => candidate.policy === policy);
    if (entry !== undefined) return entry.hash;
    return policy.id;
  }

  async #persist(record: ShadowRecord): Promise<void> {
    await this.store.harness.commit(async (tx) => {
      await writeFamilyInTx(tx, ShadowRecordDocFamily, record.policyId, record);
    }, this.store.context);
  }

  #resultFromRecord(record: ShadowRecord): ShadowDiscoveryResult {
    return {
      status: record.result,
      policyId: record.policyId,
      policyHash: record.policyHash,
      namespace: record.namespace,
      observedAt: record.observedAt,
      itemsConsidered: record.itemsConsidered,
      observationsApplied: record.observationsApplied,
      predictions: record.predictions,
      ...(record.selected === undefined ? {} : { selected: record.selected }),
      ...(record.error === undefined ? {} : { error: record.error }),
    };
  }

  async #discoverPolicy(entry: LoadedCoordinationPolicy): Promise<ShadowDiscoveryResult> {
    const snapshotPath = this.discovery?.snapshotPath;
    if (snapshotPath === undefined) {
      return this.#recordFailure(entry, this.clock.now(), this.clock.now(), {
        code: "discovery_unconfigured",
        message: "no coordination discovery snapshot is configured",
      });
    }
    const read = await this.#reader.read({
      policyId: entry.id,
      policy: entry.policy,
      path: snapshotPath,
    });
    if (!read.ok) {
      return this.#recordFailure(
        entry,
        this.clock.now(),
        this.clock.now(),
        read.error,
        true,
      );
    }
    const snapshot = read.snapshot;
    const now = Math.max(this.clock.now(), snapshot.observedAt);
    if (snapshot.result === "api_error") {
      return this.#recordFailure(
        entry,
        snapshot.observedAt,
        now,
        snapshot.error ?? { code: "api_error" },
        true,
      );
    }
    return this.#applyFixture(entry, snapshot, now);
  }

  async #applyFixture(
    entry: LoadedCoordinationPolicy,
    snapshot: ShadowFixtureSnapshot,
    now: number,
  ): Promise<ShadowDiscoveryResult> {
    const existing = await this.store.listItems();
    const existingById = new Map(existing.map((item) => [item.id, item] as const));
    const fixtureItems = snapshot.items ?? [];
    const fixtureIds = new Set<string>();
    const failures = (code: string, message: string): Promise<ShadowDiscoveryResult> =>
      this.#recordFailure(entry, snapshot.observedAt, now, { code, message });

    for (const item of fixtureItems) {
      if (fixtureIds.has(item.id)) return failures("fixture_invalid", "duplicate item id in fixture");
      fixtureIds.add(item.id);
      if (item.namespace !== entry.namespace || item.policyHash !== entry.hash) {
        return failures(
          "fixture_invalid",
          `fixture item ${item.id} does not belong to policy namespace/hash`,
        );
      }
      const prior = existingById.get(item.id);
      if (prior !== undefined) {
        if (prior.namespace !== entry.namespace || prior.policyHash !== entry.hash) {
          return failures(
            "fixture_conflict",
            `fixture item ${item.id} collides with an item outside policy namespace/hash`,
          );
        }
        if (prior.externalKey !== item.externalKey) {
          return failures(
            "fixture_conflict",
            `fixture item ${item.id} collides with an item for another externalKey`,
          );
        }
        if (prior.version === 0 && canonicalJson(prior) !== canonicalJson(item)) {
          return failures(
            "fixture_conflict",
            `fixture item ${item.id} collides with a different stored item`,
          );
        }
      }
      // Fixture items are initial registrations. On replay the stored item may have advanced
      // through observations; observations carry later mutations and dedupe by id+payload.
    }
    const fixtureObservations = snapshot.observations ?? [];
    for (const observation of fixtureObservations) {
      const fixtureTarget = fixtureIds.has(observation.itemId);
      const existingTarget = existingById.get(observation.itemId);
      if (!fixtureTarget && existingTarget === undefined) {
        return failures(
          "fixture_invalid",
          `observation ${observation.id} names an unknown item`,
        );
      }
      if (
        existingTarget !== undefined &&
        (existingTarget.namespace !== entry.namespace || existingTarget.policyHash !== entry.hash)
      ) {
        return failures(
          "fixture_conflict",
          `observation ${observation.id} targets an item outside policy namespace/hash`,
        );
      }
    }

    const batch = await this.store.applyFixtureBatch({
      namespace: entry.namespace,
      policyHash: entry.hash,
      items: fixtureItems,
      observations: fixtureObservations,
      now,
    });
    if (batch.status === "conflict") {
      return failures(
        batch.code ?? "fixture_conflict",
        batch.message ?? "fixture batch rejected",
      );
    }
    const observationsApplied = batch.observationsApplied;

    const built = await this.#buildSnapshot(entry.policy);
    const { predictions, selected } = this.#predict(entry.policy, built, now);
    const itemsConsidered = Object.values(built.items).filter(
      (item) => item.namespace === entry.namespace && item.policyHash === entry.hash,
    ).length;
    const record: ShadowRecord = {
      schemaVersion: SHADOW_RECORD_SCHEMA_VERSION,
      policyId: entry.id,
      policyHash: entry.hash,
      namespace: entry.namespace,
      repo: entry.repo,
      mode: "shadow",
      observedAt: snapshot.observedAt,
      result: "ok",
      itemsConsidered,
      observationsApplied,
      predictions,
      ...(selected === undefined ? {} : { selected }),
    };
    await this.#persist(record);
    return this.#resultFromRecord(record);
  }

  async #recordFailure(
    entry: LoadedCoordinationPolicy,
    observedAt: number,
    now: number,
    error: { readonly code: string; readonly message?: string | undefined },
    applyApiErrorObservations = false,
  ): Promise<ShadowDiscoveryResult> {
    const safe = safeError(error.code, error.message);
    let observationsApplied = 0;
    const items = (await this.store.listItems()).filter(
      (item) => item.namespace === entry.namespace && item.policyHash === entry.hash,
    );
    if (applyApiErrorObservations) {
      const observations = items.map((item) => ({
        id: `shadow-api-error-${sha256Text(
          canonicalJson([entry.id, observedAt, item.id]),
        ).slice(0, 32)}`,
        itemId: item.id,
        epoch: item.epoch,
        revision: item.revision,
        kind: "api_error" as const,
        observedAt,
        expectedVersion: item.version,
        outcome: "unknown" as const,
      }));
      if (observations.length > 0) {
        const batch = await this.store.applyFixtureBatch({
          namespace: entry.namespace,
          policyHash: entry.hash,
          items: [],
          observations,
          now,
        });
        if (batch.status === "applied") observationsApplied = batch.observationsApplied;
      }
    }
    const record: ShadowRecord = {
      schemaVersion: SHADOW_RECORD_SCHEMA_VERSION,
      policyId: entry.id,
      policyHash: entry.hash,
      namespace: entry.namespace,
      repo: entry.repo,
      mode: "shadow",
      observedAt,
      result: "api_error",
      error: safe,
      itemsConsidered: items.length,
      observationsApplied,
      predictions: [],
    };
    await this.#persist(record);
    return this.#resultFromRecord(record);
  }
}
