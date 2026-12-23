/**
 * Argos v2 durable admission host (Phase 7 test fixture; not exposed over RPC/CLI yet).
 *
 * One verified private v2 home owns one file-backed pi-durable SQLite store (or an injected
 * storage for process-free tests). `admit` authenticates first, reloads the operator policy,
 * authorizes the real project, validates submitted input/options, matches a home-scoped receipt,
 * invokes the isolated artifact provider for a new request, and commits the artifact document,
 * run document, root task, initial event, run index and receipt atomically. The root task is held
 * at a durable barrier with no production workflow handler; it never succeeds and never launches
 * an executor. No source, compiled bytes, input values or credentials are logged or placed in
 * events/receipts/errors.
 */

import { randomBytes } from "node:crypto";

import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { Models } from "@earendil-works/pi-ai/models";
import {
  Harness,
  createRegistry,
  defineExtension,
  type ConversationId,
  type Cursor,
  type DocumentRecord,
  type Storage,
  type TaskId,
  type TaskRecord,
  type Tx,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

import {
  validateEventSequence,
  type ArtifactEnvelope,
  type EventEnvelope,
} from "../contracts.js";
import { ArgosV2Error, isArgosV2Error } from "../errors.js";
import {
  assertV2StoragePathsSafe,
  enforceV2StorageModes,
  ensureV2StorageIdentity,
  openV2Home,
  v2DatabasePath,
  type V2HomeIdentity,
} from "../home.js";
import {
  tightenLimits,
  validatePolicyLimits,
  type V2PolicyLimits,
} from "../limits.js";
import {
  authorizeFrozenProject,
  createPolicySnapshot,
  intersectWorkerWriteMode,
  loadV2Policy,
  requireFrozenRoleGrant,
  requireRoleGrant,
  type PolicySnapshotValue,
  type RoleGrantValue,
  type V2PolicyValue,
  type WorkerWriteMode,
} from "../policy.js";
import { validateWorkflowSource } from "../evaluator/supervisor.js";
import {
  authorizeAdmissionProject,
  createInitialAdmissionEvent,
  prepareAdmissionRequest,
  resolveNewAdmissionLimits,
  validateAdmissionInput,
  verifyArtifactSource,
  type AdmitWorkflowRequest,
  type AdmittedRun,
  type AdmissionAuthenticator,
  type ArtifactProvider,
} from "./admission.js";
import {
  artifactDigestOf,
  hydrateArtifactDocument,
  persistArtifactInTx,
  validateArtifactForAdmission,
} from "./artifacts.js";
import {
  ArtifactDocumentFamily,
  EventsDocumentFamily,
  ReceiptDocumentFamily,
  RunDocumentFamily,
  RunsIndexDoc,
  V2_EXTENSION_NAME,
  V2_ROOT_TASK_NAME,
  createV2RootTaskDefinition,
  emptyEventsDocSeed,
  emptyReceiptDocSeed,
  emptyRunDocSeed,
  type ArtifactDocumentValue,
  type EventsDocumentValue,
  type ReceiptDocumentValue,
  type RunDocumentValue,
} from "./documents.js";
import {
  assertReceiptPayload,
  copyReceipt,
  readReceiptSnapshot,
  receiptKey,
} from "./receipts.js";

export interface V2Clock {
  now(): number;
  setTimer?(
    callback: () => void,
    delayMs: number,
    options: { readonly background: boolean },
  ): (() => void) | undefined;
}

export interface V2HostOptions {
  /** Explicit v2 home path; otherwise `ARGOS_V2_HOME` or `~/.argos/v2/`. */
  readonly home?: string;
  /** Environment used to resolve the home and v1 override; defaults to `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Test seam for ownership checks; defaults to the effective uid. */
  readonly expectedUid?: number;
  readonly clock?: V2Clock;
  /** Injected durable storage (unit tests); defaults to the private `argos.sqlite` file. */
  readonly storage?: Storage;
  /** Artifact producer; defaults to the isolated compiler/schema supervisor. */
  readonly artifactProvider?: ArtifactProvider;
  /** Required authentication gate called before any authorization/prior-receipt lookup. */
  readonly authenticate: AdmissionAuthenticator;
}

export interface AdmissionTaskCount {
  readonly kind: string;
  readonly total: number;
  readonly live: number;
}

export interface AdmissionCounts {
  readonly tasks: {
    readonly total: number;
    readonly live: number;
    readonly root: number;
    readonly byKind: readonly AdmissionTaskCount[];
  };
  readonly documents: {
    readonly runs: number;
    readonly artifacts: number;
    readonly receipts: number;
    readonly events: number;
    readonly indexes: number;
  };
  readonly indexRunIds: readonly string[];
}

export interface DispatchAuthorization {
  readonly runId: string;
  readonly role: string;
  readonly projectRoot: string;
  readonly matchedRoot: string;
  readonly grant: RoleGrantValue;
  readonly workerWriteMode: WorkerWriteMode;
  readonly limits: V2PolicyLimits;
}

// ------------------------------------------------------------------ run id (ULID-like, local to v2)

const ULID_ENCODING = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
let lastRunIdTime = -1;
let lastRunIdRandom: Uint8Array | undefined;

function encodeBase32(value: bigint, length: number): string {
  let remaining = value;
  let output = "";
  for (let index = 0; index < length; index += 1) {
    const digit = Number(remaining % 32n);
    output = `${ULID_ENCODING[digit] ?? "0"}${output}`;
    remaining /= 32n;
  }
  return output;
}

function incrementRandom(bytes: Uint8Array): Uint8Array {
  const next = Uint8Array.from(bytes);
  for (let index = next.length - 1; index >= 0; index -= 1) {
    const current = next[index] ?? 0;
    if (current < 255) {
      next[index] = current + 1;
      return next;
    }
    next[index] = 0;
  }
  return next;
}

function randomValue(bytes: Uint8Array): bigint {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  return value;
}

function generateRunId(now: number): string {
  let time = Math.floor(now);
  if (lastRunIdRandom === undefined || time > lastRunIdTime) {
    lastRunIdRandom = Uint8Array.from(randomBytes(10));
  } else {
    time = lastRunIdTime;
    lastRunIdRandom = incrementRandom(lastRunIdRandom);
  }
  lastRunIdTime = time;
  return `${encodeBase32(BigInt(time), 10)}${encodeBase32(randomValue(lastRunIdRandom), 16)}`;
}

// ------------------------------------------------------------------ model stub (no model in control flow)

function createV2StubModels(): Models {
  const message = "argos v2: admission never consults a model";
  const touched = (): never => {
    throw new Error(message);
  };
  return new Proxy(
    {},
    {
      get(_target, property) {
        if (typeof property === "symbol" || property === "then" || property === "toJSON") {
          return undefined;
        }
        if (property === "getAuth") return touched;
        throw new Error(message);
      },
      has: () => false,
    },
  ) as unknown as Models;
}

// ------------------------------------------------------------------ host

export class V2Host {
  readonly #harness: Harness;
  readonly #context: Context;
  readonly #home: V2HomeIdentity;
  readonly #storage: Storage;
  readonly #dbPath: string | undefined;
  readonly #clock: V2Clock;
  readonly #authenticate: AdmissionAuthenticator;
  readonly #artifactProvider: ArtifactProvider;
  readonly #rootTask: ReturnType<typeof createV2RootTaskDefinition>;
  readonly #rootConversationId: ConversationId;
  #closed = false;

  private constructor(init: {
    harness: Harness;
    context: Context;
    home: V2HomeIdentity;
    storage: Storage;
    dbPath?: string;
    clock: V2Clock;
    authenticate: AdmissionAuthenticator;
    artifactProvider: ArtifactProvider;
    rootTask: ReturnType<typeof createV2RootTaskDefinition>;
    rootConversationId: ConversationId;
  }) {
    this.#harness = init.harness;
    this.#context = init.context;
    this.#home = init.home;
    this.#storage = init.storage;
    if (init.dbPath !== undefined) this.#dbPath = init.dbPath;
    this.#clock = init.clock;
    this.#authenticate = init.authenticate;
    this.#artifactProvider = init.artifactProvider;
    this.#rootTask = init.rootTask;
    this.#rootConversationId = init.rootConversationId;
  }

  static async open(options: V2HostOptions): Promise<V2Host> {
    if (typeof options.authenticate !== "function") {
      throw new ArgosV2Error("invalid_request", "a v2 host requires an authentication gate");
    }
    const home = openV2Home({
      ...(options.home === undefined ? {} : { home: options.home }),
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.expectedUid === undefined ? {} : { expectedUid: options.expectedUid }),
      create: true,
    });
    let storage: Storage;
    let dbPath: string | undefined;
    if (options.storage !== undefined) {
      storage = options.storage;
    } else {
      const path = v2DatabasePath(home);
      assertV2StoragePathsSafe(path, home.uid);
      ensureV2StorageIdentity(home, home.uid);
      const opened = await openNodeSqliteStorage(path);
      try {
        enforceV2StorageModes(path, home.uid);
      } catch (error) {
        try {
          await opened.close(BACKGROUND_CONTEXT);
        } catch {
          // Preserve the mode refusal.
        }
        throw error;
      }
      storage = opened;
      dbPath = path;
    }

    const rootTask = createV2RootTaskDefinition();
    const registry = createRegistry();
    registry.install(defineExtension({ name: V2_EXTENSION_NAME, tasks: [rootTask] }));
    const clock: V2Clock = options.clock ?? { now: () => Date.now() };
    const harnessOptions = {
      models: createV2StubModels(),
      registry,
      now: () => clock.now(),
      ...(clock.setTimer === undefined
        ? {}
        : { setTimer: clock.setTimer.bind(clock) }),
      onReport: () => undefined,
    };
    const context = BACKGROUND_CONTEXT;
    let harness: Harness;
    let rootConversationId: ConversationId;
    try {
      harness = await Harness.open(storage, harnessOptions, context);
      const root = await harness.root(context);
      rootConversationId = root.id;
      if (dbPath !== undefined) enforceV2StorageModes(dbPath, home.uid);
    } catch (error) {
      try {
        await storage.close(context);
      } catch {
        // Opening may already have closed the storage.
      }
      throw error;
    }
    // Deliberately do not call `harness.resume()`: the root task stays at its pending barrier.
    const provider: ArtifactProvider =
      options.artifactProvider ?? ((source: string) => validateWorkflowSource(source));
    return new V2Host({
      harness,
      context,
      home,
      storage,
      ...(dbPath === undefined ? {} : { dbPath }),
      clock,
      authenticate: options.authenticate,
      artifactProvider: provider,
      rootTask,
      rootConversationId,
    });
  }

  get home(): V2HomeIdentity {
    return this.#home;
  }

  get closed(): boolean {
    return this.#closed;
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new ArgosV2Error("lock_unavailable", "the argos v2 host is closed");
    }
  }

  async #authenticateRequest(request: AdmitWorkflowRequest): Promise<void> {
    try {
      await this.#authenticate(request);
    } catch {
      throw new ArgosV2Error("unauthorized", "admission is not authorized");
    }
  }

  async #obtainArtifact(source: string): Promise<ArtifactEnvelope> {
    try {
      return await this.#artifactProvider(source);
    } catch (error) {
      if (isArgosV2Error(error)) throw error;
      throw new ArgosV2Error("internal_error", "artifact creation failed");
    }
  }

  async #priorResult(receipt: Readonly<ReceiptDocumentValue>): Promise<AdmittedRun> {
    const run = await this.#harness.snapshot(RunDocumentFamily, receipt.runId, this.#context);
    if (run === undefined || run.runId === "") {
      throw new ArgosV2Error("internal_error", "receipt references a missing run");
    }
    return { runId: receipt.runId, status: run.status };
  }

  /**
   * Admit one frozen root for a request id. Authentication and current policy authorization run
   * before any prior receipt is returned; a new request compiles through the isolated provider,
   * validates input against the frozen schema, and commits every durable document atomically.
   * Returns only `{runId, status}` and only after the commit resolves.
   */
  async admit(request: AdmitWorkflowRequest): Promise<AdmittedRun> {
    this.#assertOpen();
    await this.#authenticateRequest(request);
    const homeIdentity = this.#home.identity;
    const initialPolicy: V2PolicyValue = loadV2Policy(this.#home);
    const initialProject = authorizeAdmissionProject(initialPolicy, request.cwd);
    const prepared = prepareAdmissionRequest({
      request,
      project: initialProject,
      homeIdentity,
    });

    const existing = await readReceiptSnapshot(
      this.#harness,
      this.#context,
      homeIdentity,
      prepared.requestId,
    );
    if (existing !== undefined) {
      assertReceiptPayload(existing, homeIdentity, prepared.requestDigest);
      return this.#priorResult(existing);
    }

    const initialLimits = resolveNewAdmissionLimits(prepared, initialPolicy);
    const rawArtifact = await this.#obtainArtifact(prepared.source);
    const artifact = validateArtifactForAdmission(rawArtifact, initialLimits);
    verifyArtifactSource(artifact, prepared.source);
    validateAdmissionInput(prepared.input, artifact.inputSchema);
    const artifactDigest = artifactDigestOf(artifact);
    const now = this.#clock.now();
    const runId = generateRunId(now);
    createInitialAdmissionEvent(runId, now, initialLimits);
    const versions = {
      sdk: artifact.versions.sdk,
      compiler: artifact.versions.compiler,
      runtime: artifact.versions.runtime,
    };

    let result: AdmittedRun;
    try {
      result = await this.#harness.commit(async (tx: Tx) => {
        await this.#authenticateRequest(request);
        // Revalidate authentication, current policy, exact project identity, limits and grants
        // after the asynchronous artifact compile and before any durable write.
        const currentPolicy: V2PolicyValue = loadV2Policy(this.#home);
        const currentProject = authorizeAdmissionProject(currentPolicy, request.cwd);
        if (currentProject.projectRoot !== prepared.projectRoot) {
          throw new ArgosV2Error(
            "project_not_allowed",
            "the canonical project identity changed during admission",
          );
        }

        const key = receiptKey(homeIdentity, prepared.requestId);
        const existingReceipt = await tx.doc(ReceiptDocumentFamily, key, emptyReceiptDocSeed());
        if (existingReceipt.runId !== "") {
          assertReceiptPayload(existingReceipt, homeIdentity, prepared.requestDigest);
          const existingRun = await tx.doc(
            RunDocumentFamily,
            existingReceipt.runId,
            emptyRunDocSeed(),
          );
          if (existingRun.runId === "") {
            throw new ArgosV2Error("internal_error", "receipt references a missing run");
          }
          return { runId: existingReceipt.runId, status: existingRun.status };
        }

        const currentLimits = resolveNewAdmissionLimits(prepared, currentPolicy);
        const currentArtifact = validateArtifactForAdmission(artifact, currentLimits);
        verifyArtifactSource(currentArtifact, prepared.source);
        const currentInput = validateAdmissionInput(prepared.input, currentArtifact.inputSchema);
        if (artifactDigestOf(currentArtifact) !== artifactDigest) {
          throw new ArgosV2Error("internal_error", "the validated artifact digest changed");
        }
        const currentEvent = createInitialAdmissionEvent(runId, now, currentLimits);
        const policySnapshot = createPolicySnapshot(currentPolicy, currentProject, currentLimits);

        // Artifact document is written in the same transaction; any later failure rolls it back.
        await persistArtifactInTx(tx, currentArtifact, currentLimits, now);
        const taskId = await tx.createTask(
          this.#rootTask,
          {
            runId,
            requestId: prepared.requestId,
            artifactDigest,
            requestDigest: prepared.requestDigest,
            createdAt: now,
          },
          { ownership: { kind: "conversation" }, conversationId: this.#rootConversationId },
        );
        const rootTaskId = String(taskId);

        const runDoc = await tx.doc(RunDocumentFamily, runId, emptyRunDocSeed());
        if (runDoc.runId !== "") {
          throw new ArgosV2Error("internal_error", "run id already exists");
        }
        runDoc.runId = runId;
        runDoc.rootTaskId = rootTaskId;
        runDoc.status = "queued";
        runDoc.cursor = 1;
        runDoc.createdAt = now;
        runDoc.updatedAt = now;
        runDoc.artifactDigest = artifactDigest;
        runDoc.requestId = prepared.requestId;
        runDoc.requestDigest = prepared.requestDigest;
        runDoc.homeIdentity = homeIdentity;
        runDoc.projectRoot = currentProject.projectRoot;
        runDoc.projectMatchedRoot = currentProject.matchedRoot;
        runDoc.input = currentInput as unknown as RunDocumentValue["input"];
        runDoc.submittedOptions = prepared.submittedOptions as unknown as RunDocumentValue["submittedOptions"];
        runDoc.policy = policySnapshot;
        runDoc.versions = versions;

        const eventsDoc = await tx.doc(EventsDocumentFamily, runId, emptyEventsDocSeed(runId));
        if (eventsDoc.runId !== runId || eventsDoc.events.length !== 0) {
          throw new ArgosV2Error("internal_error", "event document already exists");
        }
        eventsDoc.events = [currentEvent as unknown as JsonValue];

        const index = await tx.doc(RunsIndexDoc);
        if (!index.ids.some((id) => id === runId)) index.ids.push(runId);

        // Re-acquire and fill the receipt draft after the table write, mirroring the v1 host.
        const receipt = await tx.doc(ReceiptDocumentFamily, key, emptyReceiptDocSeed());
        receipt.requestId = prepared.requestId;
        receipt.homeIdentity = homeIdentity;
        receipt.requestDigest = prepared.requestDigest;
        receipt.runId = runId;
        receipt.rootTaskId = rootTaskId;
        receipt.artifactDigest = artifactDigest;
        receipt.createdAt = now;

        return { runId, status: "queued" };
      }, this.#context);
    } catch (error) {
      if (isArgosV2Error(error)) throw error;
      throw new ArgosV2Error("internal_error", "admission commit failed", { cause: error });
    }
    if (this.#dbPath !== undefined) enforceV2StorageModes(this.#dbPath, this.#home.uid);
    return result;
  }

  /**
   * Recheck current policy restrictions against one frozen run before future dispatch. The
   * frozen role mapping must exist in the snapshot (a later grant cannot widen a frozen run),
   * current policy must still allow the project and keep the exact same executor/target, and
   * current limits can only tighten the frozen effective limits.
   */
  async recheckDispatch(runId: string, role: string): Promise<DispatchAuthorization> {
    this.#assertOpen();
    const run = await this.#harness.snapshot(RunDocumentFamily, runId, this.#context);
    if (run === undefined || run.runId === "") {
      throw new ArgosV2Error("run_unknown", `unknown run ${runId}`);
    }
    const snapshot = run.policy as PolicySnapshotValue;
    const frozenGrant = requireFrozenRoleGrant(snapshot, role);
    const frozenLimits = validatePolicyLimits(snapshot.limits);
    const policy = loadV2Policy(this.#home);
    const project = authorizeFrozenProject(policy, run.projectRoot);
    const currentGrant = requireRoleGrant(policy, role);
    if (currentGrant.executor !== frozenGrant.executor || currentGrant.target !== frozenGrant.target) {
      throw new ArgosV2Error(
        "policy_denied",
        "the frozen role grant no longer matches the current operator policy",
      );
    }
    if (snapshot.workers?.trust !== "trusted") {
      throw new ArgosV2Error("policy_denied", "the frozen worker trust mode is invalid");
    }
    const workerWriteMode = intersectWorkerWriteMode(snapshot.workers.write, policy.workers.write);
    return Object.freeze({
      runId,
      role,
      projectRoot: project.projectRoot,
      matchedRoot: project.matchedRoot,
      grant: frozenGrant,
      workerWriteMode,
      limits: tightenLimits(frozenLimits, policy.limits),
    });
  }

  async getRun(runId: string): Promise<RunDocumentValue | undefined> {
    this.#assertOpen();
    const value = await this.#harness.snapshot(RunDocumentFamily, runId, this.#context);
    if (value === undefined) return undefined;
    return JSON.parse(JSON.stringify(value)) as RunDocumentValue;
  }

  async getEvents(runId: string): Promise<EventEnvelope[]> {
    this.#assertOpen();
    const value: Readonly<EventsDocumentValue> | undefined = await this.#harness.snapshot(
      EventsDocumentFamily,
      runId,
      this.#context,
    );
    if (value === undefined) return [];
    if (value.runId !== runId) {
      throw new ArgosV2Error("internal_error", "the stored event document has the wrong run id");
    }
    try {
      return validateEventSequence(value.events as unknown[]);
    } catch {
      throw new ArgosV2Error("internal_error", "the stored event document is invalid");
    }
  }

  async getArtifact(artifactDigest: string): Promise<ArtifactEnvelope | undefined> {
    this.#assertOpen();
    const value = await this.#harness.snapshot(
      ArtifactDocumentFamily,
      artifactDigest,
      this.#context,
    );
    if (value === undefined) return undefined;
    return hydrateArtifactDocument(value as ArtifactDocumentValue, artifactDigest);
  }

  async getReceipt(requestId: string): Promise<ReceiptDocumentValue | undefined> {
    this.#assertOpen();
    const value = await this.#harness.snapshot(
      ReceiptDocumentFamily,
      receiptKey(this.#home.identity, requestId),
      this.#context,
    );
    if (value === undefined || value.runId === "") return undefined;
    return copyReceipt(value);
  }

  async listRunIds(): Promise<string[]> {
    this.#assertOpen();
    const index = await this.#harness.snapshot(RunsIndexDoc, this.#context);
    if (index === undefined) return [];
    return index.ids.filter((id): id is string => typeof id === "string");
  }

  async getTaskRecord(
    taskId: string,
  ): Promise<TaskRecord<JsonValue, JsonValue, JsonValue> | undefined> {
    this.#assertOpen();
    const numeric = Number(taskId);
    if (!Number.isInteger(numeric)) return undefined;
    return this.#harness.getTask<JsonValue>(numeric as TaskId<JsonValue>, this.#context);
  }

  /** Test-facing durable counts over pi-durable's own task and document tables. */
  async inspectCounts(): Promise<AdmissionCounts> {
    this.#assertOpen();
    const context = this.#context;
    const tasks: TaskRecord<JsonValue, JsonValue, JsonValue>[] = [];
    let taskCursor: Cursor | undefined;
    for (;;) {
      const page = await this.#storage.scanTasks({}, 256, taskCursor, context);
      tasks.push(...page.items);
      if (page.next === undefined) break;
      taskCursor = page.next;
    }
    const documents: DocumentRecord[] = [];
    let docCursor: Cursor | undefined;
    for (;;) {
      const page = await this.#storage.scanDocuments(
        { scope: { kind: "session" }, at: "current" },
        256,
        docCursor,
        context,
      );
      documents.push(...page.items);
      if (page.next === undefined) break;
      docCursor = page.next;
    }
    const aliveDocs = documents.filter((record) => record.retiredAt === undefined);
    const docsByKind = new Map<string, number>();
    for (const record of aliveDocs) {
      docsByKind.set(record.kind, (docsByKind.get(record.kind) ?? 0) + 1);
    }
    const taskByKind = new Map<string, { total: number; live: number }>();
    let liveTasks = 0;
    for (const record of tasks) {
      const live = record.state.status !== "terminal";
      if (live) liveTasks += 1;
      const current = taskByKind.get(record.kind) ?? { total: 0, live: 0 };
      current.total += 1;
      if (live) current.live += 1;
      taskByKind.set(record.kind, current);
    }
    const byKind = [...taskByKind.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([kind, counts]) => ({ kind, total: counts.total, live: counts.live }));
    const index = await this.#harness.snapshot(RunsIndexDoc, context);
    const indexRunIds =
      index === undefined ? [] : index.ids.filter((id): id is string => typeof id === "string");
    return {
      tasks: {
        total: tasks.length,
        live: liveTasks,
        root: tasks.filter((record) => record.kind === V2_ROOT_TASK_NAME).length,
        byKind,
      },
      documents: {
        runs: docsByKind.get("argos.v2.run") ?? 0,
        artifacts: docsByKind.get("argos.v2.artifact") ?? 0,
        receipts: docsByKind.get("argos.v2.receipt") ?? 0,
        events: docsByKind.get("argos.v2.events") ?? 0,
        indexes: docsByKind.get("argos.v2.runs") ?? 0,
      },
      indexRunIds,
    };
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#harness.close(this.#context);
  }
}
