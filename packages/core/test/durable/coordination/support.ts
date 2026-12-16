/** Shared fixtures for the Phase 2 coordination storage suites. */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MemoryStorage } from "@earendil-works/pi-durable";

import {
  WorkItemSchema,
  ObservationSchema,
  StageSettlementSchema,
  type Observation,
  type StageSettlement,
  type WorkItem,
} from "../../../src/coordination/model.js";
import type { Dependency } from "../../../src/coordination/model.js";
import { ArgosHost } from "../../../src/durable/host.js";
import type { StepExecutor } from "../../../src/durable/context.js";
import { CoordinationStore } from "../../../src/durable/coordination/store.js";
import { FakeClock } from "../../fakes/clock.js";
import { FakeExecutor } from "../../fakes/executor.js";

export const BASE = 1_767_225_600_000;
export const POLICY_HASH = "e6c6977b9515659a89f8a5edd65761bd4a699e3793e35bac5f84dbac84d23eda";

export type StorageKind = "memory" | "sqlite";

export interface HostFixture {
  readonly host: ArgosHost;
  readonly store: CoordinationStore;
  readonly clock: FakeClock;
  readonly executor: StepExecutor;
  readonly home: string;
  readonly cwd: string;
  cleanup(): Promise<void>;
}

export function makeTempDirectory(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export async function makeFixture(
  kind: StorageKind,
  options: { readonly start?: number; readonly executor?: StepExecutor } = {},
): Promise<HostFixture> {
  const home = makeTempDirectory(`argos-coordination-${kind}-`);
  const cwd = makeTempDirectory(`argos-coordination-cwd-`);
  const clock = new FakeClock(options.start ?? BASE);
  const executor = options.executor ?? new FakeExecutor();
  const host = await ArgosHost.open({
    ...(kind === "memory" ? { storage: new MemoryStorage() } : {}),
    home,
    clock,
    executor,
  });
  const store = new CoordinationStore(host.harness, host.context);
  return {
    host,
    store,
    clock,
    executor,
    home,
    cwd,
    cleanup: async () => {
      await host.close();
      rmSync(home, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    },
  };
}

export function sampleItem(overrides: Partial<WorkItem> = {}): WorkItem {
  return WorkItemSchema.parse({
    id: "item-a",
    namespace: "synthetic",
    externalKey: "bitbucket:workspace:repo-alpha:pr:101",
    revision: "rev-a-1",
    head: "h1",
    epoch: 1,
    version: 0,
    policyHash: POLICY_HASH,
    state: "new",
    ...overrides,
  });
}

export function sampleObservation(overrides: Partial<Observation> = {}): Observation {
  return ObservationSchema.parse({
    id: "obs-a-inspect",
    itemId: "item-a",
    epoch: 1,
    revision: "rev-a-1",
    kind: "evidence_result",
    observedAt: BASE,
    expectedVersion: 0,
    fact: "inspection_ok",
    producer: "stage:inspect",
    outcome: "verified",
    dispatchId: "dispatch-a-inspect-1",
    reference: { type: "step-result", dispatchId: "dispatch-a-inspect-1" },
    ...overrides,
  });
}

export function sampleSettlement(overrides: Partial<StageSettlement> = {}): StageSettlement {
  return StageSettlementSchema.parse({
    id: "settle-a-inspect-1",
    itemId: "item-a",
    epoch: 1,
    revision: "rev-a-1",
    stageId: "inspect",
    attempt: 1,
    dispatchId: "dispatch-a-inspect-1",
    runId: "run-a-inspect-1",
    status: "succeeded",
    expectedVersion: 1,
    fact: "inspection_ok",
    producer: "stage:inspect",
    evidenceId: "ev-settle-inspect",
    reference: { type: "step-result", dispatchId: "dispatch-a-inspect-1" },
    ...overrides,
  });
}

export function dependency(itemId: string, fact = "merged"): Dependency {
  return {
    itemId,
    fact,
    producer: "external-adapter:bitbucket-merge-readback",
  };
}

export const STORAGE_KINDS: readonly StorageKind[] = ["memory", "sqlite"];
