/** Shared setup for the Phase 3 coordination shadow/item tests. */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { normalizePolicy, policyHash, type Policy } from "../../src/coordination/policy.js";
import { CoordinationStore } from "../../src/durable/coordination/store.js";
import { ArgosHost } from "../../src/durable/host.js";
import { MemoryStorage } from "@earendil-works/pi-durable";

import { FakeClock } from "../fakes/clock.js";
import { FakeExecutor } from "../fakes/executor.js";

export const SHADOW_BASE = 1_767_225_600_000;
export const SHADOW_POLICY_HASH =
  "a50867a0d809ce9c45512a1ec8d0e6cc712b79d58d4cdfdf8f926ea3d91a99fa";

export function fixtureFile(name: string): string {
  return join(
    new URL(`../fixtures/coordination/${name}`, import.meta.url).pathname,
  );
}

export function shadowPolicy(): Policy {
  return normalizePolicy(JSON.parse(readFileSync(fixtureFile("shadow-policy.json"), "utf8")) as unknown);
}

export interface ShadowCoordinationFiles {
  readonly dir: string;
  readonly policy: Policy;
  readonly hash: string;
  readonly snapshotPath: string;
}

/**
 * Write `$ARGOS_HOME/coordination/{allowlist.json,policies/<id>.json,snapshot.json}` from the
 * committed fixtures. Tests call this before `ArgosHost.open({ coordination: { mode: "shadow" } })`.
 */
export function writeShadowCoordination(
  home: string,
  options: {
    readonly snapshotFile?: string;
    readonly scheduleId?: string;
    readonly policyHashOverride?: string;
  } = {},
): ShadowCoordinationFiles {
  const dir = join(home, "coordination");
  mkdirSync(join(dir, "policies"), { recursive: true });
  const policyRaw = readFileSync(fixtureFile("shadow-policy.json"), "utf8");
  const policy = normalizePolicy(JSON.parse(policyRaw) as unknown);
  const hash = policyHash(policy);
  writeFileSync(join(dir, "policies", "shadow-pr-check-v1.json"), policyRaw, "utf8");
  const snapshotPath = join(dir, "snapshot.json");
  const snapshotName = options.snapshotFile ?? "shadow-discovery-ok.json";
  writeFileSync(snapshotPath, readFileSync(fixtureFile(snapshotName), "utf8"), "utf8");
  writeFileSync(
    join(dir, "allowlist.json"),
    `${JSON.stringify(
      {
        policies: [
          {
            id: policy.id,
            namespace: policy.namespace,
            repo: policy.repo,
            policyHash: options.policyHashOverride ?? hash,
            file: "policies/shadow-pr-check-v1.json",
          },
        ],
        discovery: {
          ...(options.scheduleId === undefined ? {} : { scheduleId: options.scheduleId }),
          snapshot: "snapshot.json",
        },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  return { dir, policy, hash, snapshotPath };
}

export interface ShadowFixture {
  readonly host: ArgosHost;
  readonly clock: FakeClock;
  readonly executor: FakeExecutor;
  readonly home: string;
  readonly files: ShadowCoordinationFiles;
  store(): CoordinationStore;
  cleanup(): Promise<void>;
}

export async function openShadowHost(
  home: string,
  options: {
    readonly snapshotFile?: string;
    readonly scheduleId?: string;
    readonly start?: number;
  } = {},
): Promise<ShadowFixture> {
  const files = writeShadowCoordination(home, {
    ...(options.snapshotFile === undefined ? {} : { snapshotFile: options.snapshotFile }),
    ...(options.scheduleId === undefined ? {} : { scheduleId: options.scheduleId }),
  });
  const clock = new FakeClock(options.start ?? SHADOW_BASE);
  const executor = new FakeExecutor();
  const host = await ArgosHost.open({
    storage: new MemoryStorage(),
    home,
    clock,
    executor,
    coordination: { mode: "shadow" },
  });
  return {
    host,
    clock,
    executor,
    home,
    files,
    store: () => new CoordinationStore(host.harness, host.context),
    cleanup: async () => {
      await host.close();
    },
  };
}
