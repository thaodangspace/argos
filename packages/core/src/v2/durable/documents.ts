/**
 * Durable v2 document families and the pre-handler root task definition.
 *
 * All v2 durable state lives in one pi-durable SQLite session inside its private v2 home. The
 * run, its frozen artifact provenance, initial event history, run index and request receipt are
 * written in a single `Harness.commit()`; artifacts are transactional documents keyed by their
 * content digest, never separate files. The root task definition deliberately has no workflow
 * handler yet: it can only park on an internal signal barrier, so Phase 7 never reports a dummy
 * success and never launches an executor.
 */

import type { JsonValue } from "@earendil-works/chord/json";
import { defineDoc, defineDocFamily, defineTask, type SignalKey } from "@earendil-works/pi-durable";

import type { PolicySnapshotValue } from "../policy.js";

export const V2_RUN_DOC_KIND = "argos.v2.run";
export const V2_ARTIFACT_DOC_KIND = "argos.v2.artifact";
export const V2_RECEIPT_DOC_KIND = "argos.v2.receipt";
export const V2_EVENTS_DOC_KIND = "argos.v2.events";
export const V2_RUNS_INDEX_DOC_KIND = "argos.v2.runs";

export const V2_ROOT_TASK_NAME = "argos.v2.root";
export const V2_EXTENSION_NAME = "argos.v2";
export const V2_ROOT_HOLD_SIGNAL = "argos.v2.root.hold";

// ------------------------------------------------------------------ run document

export type RunDocumentValue = {
  runId: string;
  rootTaskId: string;
  status: string;
  cursor: number;
  createdAt: number;
  updatedAt: number;
  artifactDigest: string;
  requestId: string;
  requestDigest: string;
  homeIdentity: string;
  projectRoot: string;
  projectMatchedRoot: string;
  input: JsonValue;
  submittedOptions: JsonValue;
  policy: PolicySnapshotValue;
  versions: { sdk: string; compiler: string; runtime: string };
};

function emptyPolicySnapshot(): PolicySnapshotValue {
  return {
    version: 1,
    allowedProjectRoots: [],
    roles: {},
    workers: { trust: "trusted", write: "read-only" },
    approvals: { mode: "voluntary" },
    limits: {},
  };
}

function clonePolicySnapshot(snapshot: PolicySnapshotValue): PolicySnapshotValue {
  const roles: Record<string, { executor: string; target: string }> = {};
  for (const key of Object.keys(snapshot.roles)) {
    const grant = snapshot.roles[key];
    if (grant !== undefined) roles[key] = { executor: grant.executor, target: grant.target };
  }
  const limits: Record<string, number> = {};
  for (const key of Object.keys(snapshot.limits)) {
    const value = snapshot.limits[key];
    if (value !== undefined) limits[key] = value;
  }
  return {
    version: snapshot.version,
    allowedProjectRoots: [...snapshot.allowedProjectRoots],
    roles,
    workers: { ...snapshot.workers },
    approvals: { ...snapshot.approvals },
    limits,
  };
}

/** Empty seed used when reading an absent run document; never persisted without assignment. */
export function emptyRunDocSeed(): RunDocumentValue {
  return {
    runId: "",
    rootTaskId: "",
    status: "queued",
    cursor: 0,
    createdAt: 0,
    updatedAt: 0,
    artifactDigest: "",
    requestId: "",
    requestDigest: "",
    homeIdentity: "",
    projectRoot: "",
    projectMatchedRoot: "",
    input: null,
    submittedOptions: {},
    policy: emptyPolicySnapshot(),
    versions: { sdk: "", compiler: "", runtime: "" },
  };
}

export const RunDocumentFamily = defineDocFamily<RunDocumentValue, RunDocumentValue>({
  kind: V2_RUN_DOC_KIND,
  version: 1,
  family: true,
  scope: "session",
  initial: (seed) => ({
    runId: seed.runId,
    rootTaskId: seed.rootTaskId,
    status: seed.status,
    cursor: seed.cursor,
    createdAt: seed.createdAt,
    updatedAt: seed.updatedAt,
    artifactDigest: seed.artifactDigest,
    requestId: seed.requestId,
    requestDigest: seed.requestDigest,
    homeIdentity: seed.homeIdentity,
    projectRoot: seed.projectRoot,
    projectMatchedRoot: seed.projectMatchedRoot,
    input: seed.input,
    submittedOptions: seed.submittedOptions,
    policy: clonePolicySnapshot(seed.policy),
    versions: { ...seed.versions },
  }),
  checkpointWhen: () => true,
});

// ------------------------------------------------------------------ artifact document

export type ArtifactDocumentValue = {
  artifactDigest: string;
  artifact: JsonValue;
  sourceSha256: string;
  compiledSha256: string;
  inputSchemaDigest: string;
  storedBytes: number;
  createdAt: number;
};

export function emptyArtifactDocSeed(): ArtifactDocumentValue {
  return {
    artifactDigest: "",
    artifact: null,
    sourceSha256: "",
    compiledSha256: "",
    inputSchemaDigest: "",
    storedBytes: 0,
    createdAt: 0,
  };
}

export const ArtifactDocumentFamily = defineDocFamily<ArtifactDocumentValue, ArtifactDocumentValue>({
  kind: V2_ARTIFACT_DOC_KIND,
  version: 1,
  family: true,
  scope: "session",
  initial: (seed) => ({
    artifactDigest: seed.artifactDigest,
    artifact: seed.artifact,
    sourceSha256: seed.sourceSha256,
    compiledSha256: seed.compiledSha256,
    inputSchemaDigest: seed.inputSchemaDigest,
    storedBytes: seed.storedBytes,
    createdAt: seed.createdAt,
  }),
  checkpointWhen: () => true,
});

// ------------------------------------------------------------------ request receipt

export type ReceiptDocumentValue = {
  requestId: string;
  homeIdentity: string;
  requestDigest: string;
  runId: string;
  rootTaskId: string;
  artifactDigest: string;
  createdAt: number;
};

export function emptyReceiptDocSeed(): ReceiptDocumentValue {
  return {
    requestId: "",
    homeIdentity: "",
    requestDigest: "",
    runId: "",
    rootTaskId: "",
    artifactDigest: "",
    createdAt: 0,
  };
}

export const ReceiptDocumentFamily = defineDocFamily<ReceiptDocumentValue, ReceiptDocumentValue>({
  kind: V2_RECEIPT_DOC_KIND,
  version: 1,
  family: true,
  scope: "session",
  initial: (seed) => ({
    requestId: seed.requestId,
    homeIdentity: seed.homeIdentity,
    requestDigest: seed.requestDigest,
    runId: seed.runId,
    rootTaskId: seed.rootTaskId,
    artifactDigest: seed.artifactDigest,
    createdAt: seed.createdAt,
  }),
  checkpointWhen: () => true,
});

// ------------------------------------------------------------------ event document

export type EventsDocumentValue = {
  runId: string;
  events: JsonValue[];
};

export function emptyEventsDocSeed(runId: string): EventsDocumentValue {
  return { runId, events: [] };
}

export const EventsDocumentFamily = defineDocFamily<EventsDocumentValue, EventsDocumentValue>({
  kind: V2_EVENTS_DOC_KIND,
  version: 1,
  family: true,
  scope: "session",
  initial: (seed) => ({ runId: seed.runId, events: [...seed.events] }),
  checkpointWhen: () => true,
});

// ------------------------------------------------------------------ run index

export type RunsIndexDocumentValue = { ids: JsonValue[] };

export const RunsIndexDoc = defineDoc<RunsIndexDocumentValue>({
  kind: V2_RUNS_INDEX_DOC_KIND,
  version: 1,
  scope: "session",
  initial: () => ({ ids: [] }),
  checkpointWhen: () => true,
});

// ------------------------------------------------------------------ root task (controlled barrier)

export type V2RootTaskInput = {
  runId: string;
  requestId: string;
  artifactDigest: string;
  requestDigest: string;
  createdAt: number;
};

export type V2RootCheckpoint = {
  phase: "hold";
  admittedAt: number;
};

export type V2RootTaskResult = {
  runId: string;
  status: "cancelled";
};

/**
 * The Phase 7 root task parks on an internal signal that no production handler sends yet. It
 * never completes successfully and never launches work; a crash/reopen leaves it pending or
 * sleeping at the same barrier until a later phase installs the real handler.
 */
export function createV2RootTaskDefinition() {
  return defineTask<V2RootTaskInput, V2RootCheckpoint, V2RootTaskResult>({
    name: V2_ROOT_TASK_NAME,
    version: 1,
    initial: (input) => ({ phase: "hold", admittedAt: input.createdAt }),
    phases: {
      hold: async (task, runtime, context) => {
        const holdSignal: SignalKey<unknown> = {
          signal: V2_ROOT_HOLD_SIGNAL,
          key: task.input.runId,
        };
        await runtime.commit(
          () => ({
            status: "sleeping",
            signals: [holdSignal],
            checkpoint: task.state.checkpoint,
          }),
          context,
        );
      },
    },
    abort: async (task, runtime, context) => {
      await runtime.commit(
        () => ({
          status: "terminal",
          outcome: {
            status: "aborted",
            reason: "cancelled before the production workflow handler exists",
            result: { runId: task.input.runId, status: "cancelled" },
          },
        }),
        context,
      );
    },
  });
}
