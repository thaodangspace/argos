import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { MemoryStorage } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it } from "vitest";

import { ArgosHost } from "../../src/durable/host.js";
import { CoordinationStore } from "../../src/durable/coordination/store.js";
import { FakeClock } from "../fakes/clock.js";
import { FakeExecutor } from "../fakes/executor.js";
import { createRpcClient } from "../../src/rpc/client.js";
import { RpcClientError } from "../../src/rpc/client.js";
import { createRpcServer, type RpcServer } from "../../src/rpc/server.js";
import { UI_COOKIE_NAME } from "../../src/rpc/session.js";
import { makeTempHome, type TempHome } from "../durable/support.js";
import {
  SHADOW_BASE,
  SHADOW_POLICY_HASH,
  openShadowHost,
  writeShadowCoordination,
  type ShadowCoordinationFiles,
} from "../coordination/shadow-support.js";

const TOKEN = "item-token-0123456789abcdef";

interface Harness {
  readonly host: ArgosHost;
  readonly server: RpcServer;
  readonly base: string;
  readonly home: TempHome;
  readonly ui: TempHome;
  readonly files: ShadowCoordinationFiles;
  readonly clock: FakeClock;
  readonly executor: FakeExecutor;
}

const open: Harness[] = [];

async function startHarness(options: { readonly ui?: boolean } = {}): Promise<Harness> {
  const home = makeTempHome();
  const ui = makeTempHome();
  mkdirSync(join(ui.home), { recursive: true });
  writeFileSync(join(ui.home, "index.html"), "<!doctype html><title>argos</title>");
  const files = writeShadowCoordination(home.home);
  const clock = new FakeClock(SHADOW_BASE);
  const executor = new FakeExecutor();
  const host = await ArgosHost.open({
    storage: new MemoryStorage(),
    home: home.home,
    clock,
    executor,
    coordination: { mode: "shadow" },
  });
  const server = await createRpcServer({
    host,
    home: home.home,
    port: 0,
    token: TOKEN,
    ...(options.ui === false ? {} : { ui: { dir: ui.home } }),
  });
  const harness: Harness = { host, server, base: server.url, home, ui, files, clock, executor };
  open.push(harness);
  return harness;
}

afterEach(async () => {
  while (open.length > 0) {
    const harness = open.pop();
    if (harness === undefined) continue;
    await harness.server.close();
    await harness.host.close();
    harness.home.cleanup();
    harness.ui.cleanup();
  }
});

function auth(token = TOKEN): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

async function call(
  h: Harness,
  method: string,
  path: string,
  options: {
    readonly body?: unknown;
    readonly token?: string | null;
    readonly headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; body: unknown; text: string }> {
  const response = await fetch(`${h.base}${path}`, {
    method,
    headers: {
      ...(options.token === null ? {} : auth(options.token ?? TOKEN)),
      ...(options.body === undefined ? {} : { "content-type": "application/json" }),
      ...(options.headers ?? {}),
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text.trim() === "" ? undefined : (JSON.parse(text) as unknown),
    text,
  };
}

function errorOf(body: unknown): { code: string; message: string; details?: Record<string, unknown> } {
  return ((body as { error?: { code: string; message: string; details?: Record<string, unknown> } })
    .error ?? { code: "", message: "" });
}

async function discovered(options: { readonly ui?: boolean } = {}): Promise<Harness> {
  const harness = await startHarness(options);
  const results = await harness.host.runShadowDiscovery();
  expect(results[0]?.status).toBe("ok");
  return harness;
}

describe("item RPC auth and origin", () => {
  it("answers 401 on every item route without a valid token", async () => {
    const harness = await discovered();
    const routes: ReadonlyArray<readonly [string, string, unknown?]> = [
      ["GET", "/items"],
      ["GET", "/items/item-b"],
      ["GET", "/items/item-b/history"],
      ["GET", "/items/item-b/stages/verify/explain"],
      ["GET", "/inbox"],
      [
        "POST",
        "/items/item-b/recheck",
        { version: 1, revision: "rev-item-b-1", epoch: 1 },
      ],
    ];
    for (const [method, path, body] of routes) {
      for (const token of [undefined, "definitely-not-the-token"] as const) {
        const response = await fetch(`${harness.base}${path}`, {
          method,
          headers: {
            ...(token === undefined ? {} : auth(token)),
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        expect(response.status, `${method} ${path}`).toBe(401);
        expect(errorOf(await response.json()).code, `${method} ${path}`).toBe("unauthorized");
      }
    }
  });

  it("requires this origin for a cookie-authenticated recheck write", async () => {
    const harness = await discovered();
    const shell = await fetch(`${harness.base}/ui/`);
    expect(shell.status).toBe(200);
    const setCookie = shell.headers.getSetCookie()[0] ?? "";
    expect(setCookie.startsWith(`${UI_COOKIE_NAME}=`)).toBe(true);
    const cookie = setCookie.split(";")[0] ?? "";
    const host = new URL(harness.base).host;

    const foreign = await call(harness, "POST", "/items/item-b/recheck", {
      token: null,
      body: { version: 1, revision: "rev-item-b-1", epoch: 1 },
      headers: { cookie, origin: "http://127.0.0.1:3000" },
    });
    expect(foreign.status).toBe(401);
    expect(errorOf(foreign.body).code).toBe("unauthorized");

    const sameOrigin = await call(harness, "POST", "/items/item-b/recheck", {
      token: null,
      body: { version: 1, revision: "rev-item-b-1", epoch: 1 },
      headers: { cookie, origin: `http://${host}` },
    });
    expect(sameOrigin.status).toBe(200);
    expect(errorOf(sameOrigin.body).code).not.toBe("unauthorized");
  });
});

describe("item RPC read routes and strict validation", () => {
  it("lists, shows, explains, histories, and returns the inbox without internal digests", async () => {
    const harness = await discovered();
    const list = await call(harness, "GET", "/items");
    expect(list.status).toBe(200);
    expect((list.body as { items: { id: string }[] }).items.map((item) => item.id)).toEqual([
      "item-a",
      "item-b",
      "item-c",
    ]);

    const blocked = await call(harness, "GET", "/items?state=blocked");
    expect(blocked.status).toBe(200);
    expect((blocked.body as { items: { id: string }[] }).items.map((item) => item.id)).toEqual([
      "item-a",
    ]);

    const show = await call(harness, "GET", "/items/item-b");
    expect(show.status).toBe(200);
    expect(show.body).toMatchObject({
      item: { id: "item-b", namespace: "shadow-pilot", version: 1 },
      policy: { id: "shadow-pr-check-v1", goal: "checks_verified" },
      stages: [
        expect.objectContaining({ stageId: "inspect" }),
        expect.objectContaining({ stageId: "verify" }),
      ],
      evidence: [expect.objectContaining({ id: "ev-b-inspect" })],
      claims: [],
    });
    expect(show.text).not.toContain("observationDigests");
    expect(show.text).not.toContain("settlementDigests");
    expect(show.text).not.toContain("/srv/repo-alpha");

    const explain = await call(harness, "GET", "/items/item-b/stages/verify/explain");
    expect(explain.status).toBe(200);
    expect(explain.body).toEqual({
      eligible: true,
      observedVersion: 1,
      epoch: 1,
      policyHash: SHADOW_POLICY_HASH,
      reasons: [],
    });
    const blockedExplain = await call(harness, "GET", "/items/item-a/stages/verify/explain");
    expect(blockedExplain.status).toBe(200);
    expect(blockedExplain.body).toMatchObject({ eligible: false, observedVersion: 0, epoch: 1 });
    expect(
      (blockedExplain.body as { reasons: { code: string }[] }).reasons.map((reason) => reason.code),
    ).toEqual(expect.arrayContaining(["human_required", "missing_evidence"]));

    const history = await call(harness, "GET", "/items/item-b/history");
    expect(history.status).toBe(200);
    const event = (
      history.body as { events: { kind: string; revision?: string; epoch?: number; stageId?: string; dispatchId?: string }[] }
    ).events.find((entry) => entry.kind === "observation_applied");
    expect(event).toMatchObject({
      revision: "rev-item-b-1",
      epoch: 1,
      stageId: "inspect",
      dispatchId: "dispatch-b-inspect-1",
    });

    const store = new CoordinationStore(harness.host.harness, harness.host.context);
    await store.recordInbox({
      itemId: "item-b",
      revision: "rev-item-b-1",
      epoch: 1,
      stageId: "verify",
      reasonKey: "approve:item-b",
      code: "human_required",
      scope: "item",
      note: "waiting for a person",
    }, SHADOW_BASE + 4000);
    const inbox = await call(harness, "GET", "/inbox");
    expect(inbox.status).toBe(200);
    const entries = (inbox.body as { entries: Record<string, unknown>[] }).entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      itemId: "item-b",
      reasonKey: "approve:item-b",
      status: "open",
    });
    expect(entries[0]).not.toHaveProperty("dedupeKey");
  });

  it("rejects bad bodies/queries, unknown items, and has no fact-write route", async () => {
    const harness = await discovered();

    for (const bad of [
      ["GET", "/items?state=unknown"],
      ["GET", "/items?nope=1"],
      ["POST", "/items/item-b/recheck", {}],
      ["POST", "/items/item-b/recheck", { version: 1, revision: "rev-item-b-1", epoch: 1, fact: "x" }],
    ] as const) {
      const [method, path, body] = bad;
      const response = await call(harness, method, path, body === undefined ? {} : { body });
      expect(response.status, `${method} ${path}`).toBe(400);
      expect(errorOf(response.body).code).toBe("invalid_request");
    }

    const unknown = await call(harness, "GET", "/items/missing");
    expect(unknown.status).toBe(404);
    expect(errorOf(unknown.body).code).toBe("item_unknown");
    const unknownHistory = await call(harness, "GET", "/items/missing/history");
    expect(unknownHistory.status).toBe(404);
    expect(errorOf(unknownHistory.body).code).toBe("item_unknown");
    const unknownExplain = await call(harness, "GET", "/items/missing/stages/verify/explain");
    expect(unknownExplain.status).toBe(404);
    expect(errorOf(unknownExplain.body).code).toBe("item_unknown");

    // No fact-write surface exists for an agent: only recheck is accepted, and unknown paths 404.
    const postItems = await call(harness, "POST", "/items", { body: {} });
    expect(postItems.status).toBe(405);
    expect(errorOf(postItems.body).code).toBe("method_not_allowed");
    for (const [method, path] of [
      ["PUT", "/items/item-b"],
      ["POST", "/items/item-b/evidence"],
      ["POST", "/items/item-b/observe"],
      ["POST", "/items/item-b/settle"],
    ] as const) {
      const response = await call(harness, method, path, { body: {} });
      expect([404, 405], `${method} ${path}`).toContain(response.status);
    }
  });

  it("returns 409 coordination_conflict and writes nothing on stale version/revision/epoch", async () => {
    const harness = await discovered();
    const before = (await call(harness, "GET", "/items/item-b")).body;

    for (const [body, reason] of [
      [{ version: 0, revision: "rev-item-b-1", epoch: 1 }, "version_conflict"],
      [{ version: 1, revision: "rev-other-secret", epoch: 1 }, "revision_conflict"],
      [{ version: 1, revision: "rev-item-b-1", epoch: 2 }, "epoch_conflict"],
    ] as const) {
      const response = await call(harness, "POST", "/items/item-b/recheck", { body });
      expect(response.status).toBe(409);
      expect(errorOf(response.body).code).toBe("coordination_conflict");
      expect(errorOf(response.body).details).toEqual({ reason });
      expect(response.text).not.toContain("rev-other-secret");
    }

    const after = (await call(harness, "GET", "/items/item-b")).body;
    expect(after).toEqual(before);

    const accepted = await call(harness, "POST", "/items/item-b/recheck", {
      body: { version: 1, revision: "rev-item-b-1", epoch: 1 },
    });
    expect(accepted.status).toBe(200);
    expect((accepted.body as { status: string }).status).toBe("requested");
    expect((await call(harness, "GET", "/items/item-b")).body).toEqual(before);
  });
});

describe("item RPC client", () => {
  it("calls every item route and maps a conflict to RpcClientError", async () => {
    const harness = await discovered();
    const client = createRpcClient({ url: harness.base, token: TOKEN, home: harness.home.home });

    expect((await client.listItems()).items.map((item) => item.id)).toEqual([
      "item-a",
      "item-b",
      "item-c",
    ]);
    expect((await client.listItems({ state: "blocked" })).items.map((item) => item.id)).toEqual([
      "item-a",
    ]);
    expect((await client.getItem("item-b")).item.id).toBe("item-b");
    expect((await client.getItemHistory("item-b")).events.length).toBeGreaterThan(0);
    expect(await client.listInbox()).toEqual({ entries: [] });
    expect((await client.explainItemStage("item-b", "verify")).eligible).toBe(true);
    expect((await client.recheckItem("item-b", { version: 1, revision: "rev-item-b-1", epoch: 1 })).status)
      .toBe("requested");

    await expect(
      client.recheckItem("item-b", { version: 0, revision: "rev-item-b-1", epoch: 1 }),
    ).rejects.toMatchObject({
      code: "coordination_conflict",
      status: 409,
      details: { reason: "version_conflict" },
    });
    const error = await client
      .recheckItem("item-b", { version: 0, revision: "rev-item-b-1", epoch: 1 })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RpcClientError);
    expect(harness.executor.launchCalls).toHaveLength(0);
  });
});
