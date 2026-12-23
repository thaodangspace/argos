/**
 * Deterministic Phase 9 test worker port and independent launch ledger.
 *
 * Unit tests run it in-process; E2E tests run it in a real host process and append one identity
 * record per effect to an independent file ledger (never prompts, arguments or results). Types
 * are imported with `import type` only so Node's type-stripping loader can import this fixture
 * directly from a spawned owner process as well as Vitest.
 */

import { appendFileSync, chmodSync } from "node:fs";

import type { WorkerLaunchRequest, WorkerPort, WorkerPortResult } from "../../../src/v2/adapters/port.js";
import type { ArtifactVersions } from "../../../src/v2/contracts.js";
import type { V2PolicyLimits } from "../../../src/v2/limits.js";

export interface TestWorkerLedgerRecord {
  readonly runId: string;
  readonly operationKey: string;
  readonly invocationId: string;
  readonly branchPath: string;
  readonly ordinal: number;
  readonly kind: string;
  readonly attempt: number;
  readonly launchId: string;
  readonly executor: string;
  readonly target: string;
  readonly role: string;
  readonly workerWriteMode: string;
  readonly limits: V2PolicyLimits;
}

export interface TestWorkerPortOptions {
  readonly executor?: string;
  readonly ledgerPath?: string;
  readonly compatible?: boolean | ((versions: ArtifactVersions) => boolean);
  readonly beforeEffect?: (request: WorkerLaunchRequest, callIndex: number) => void | Promise<void>;
  readonly respond: (
    request: WorkerLaunchRequest,
    callIndex: number,
  ) => WorkerPortResult | Promise<WorkerPortResult>;
}

export interface TestWorkerPort extends WorkerPort {
  readonly calls: readonly TestWorkerLedgerRecord[];
}

export function createTestWorkerPort(options: TestWorkerPortOptions): TestWorkerPort {
  const calls: TestWorkerLedgerRecord[] = [];
  const executor = options.executor ?? "hc";
  const port: TestWorkerPort = {
    executor,
    calls,
    ...(options.compatible === undefined
      ? {}
      : {
          isCompatible:
            typeof options.compatible === "function"
              ? options.compatible
              : () => options.compatible === true,
        }),
    async execute(request: WorkerLaunchRequest): Promise<WorkerPortResult> {
      const index = calls.length;
      if (options.beforeEffect !== undefined) {
        await options.beforeEffect(request, index);
      }
      const record: TestWorkerLedgerRecord = {
        runId: request.runId,
        operationKey: request.operationKey,
        invocationId: request.invocationId,
        branchPath: request.branchPath,
        ordinal: request.ordinal,
        kind: request.kind,
        attempt: request.attempt,
        launchId: request.launchId,
        executor: request.executor,
        target: request.target,
        role: request.role,
        workerWriteMode: request.workerWriteMode,
        limits: request.limits,
      };
      calls.push(record);
      if (options.ledgerPath !== undefined) {
        appendFileSync(options.ledgerPath, `${JSON.stringify(record)}\n`, { mode: 0o600 });
        chmodSync(options.ledgerPath, 0o600);
      }
      return await options.respond(request, index);
    },
  };
  return port;
}
