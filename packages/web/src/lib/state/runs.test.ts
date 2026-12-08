import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RunSummary } from "@thaodangspace/argos-core/rpc/contracts";

import { createApi, type FetchLike } from "../api.js";
import type { EventSourceLike } from "../events.js";
import { RunsStore, SNAPSHOT_GRACE_MS } from "./runs.svelte.js";

class FakeSource implements EventSourceLike {
  static sources: FakeSource[] = [];
  readonly #listeners = new Map<string, (event: { data: string }) => void>();
  onopen: EventSourceLike["onopen"] = null;
  onerror: EventSourceLike["onerror"] = null;

  constructor() {
    FakeSource.sources.push(this);
  }

  addEventListener(type: string, listener: (event: { data: string }) => void): void {
    this.#listeners.set(type, listener);
  }

  emit(type: string, data: unknown): void {
    this.#listeners.get(type)?.({ data: JSON.stringify(data) });
  }

  close(): void {}
}

const run: RunSummary = {
  id: "01J0000000000000000000000A",
  playbookId: "release",
  playbookHash: "h",
  status: "running",
  inputs: {},
  cwd: "/repo",
  steps: [],
  gates: [],
  after: [],
  createdAt: 1,
  updatedAt: 2,
  seq: 1,
};
const newer: RunSummary = { ...run, status: "completed", updatedAt: 3, seq: 2 };
const other: RunSummary = { ...run, id: "01J0000000000000000000000B", createdAt: 0, updatedAt: 1 };

function source(): FakeSource {
  const latest = FakeSource.sources.at(-1);
  if (latest === undefined) throw new Error("no EventSource was opened");
  return latest;
}

function harness(store: RunsStore) {
  // Use the real API client and the real SSE subscriber; stub only their transports.
  const fetchImpl = vi.fn<FetchLike>(async () => Response.json({ runs: [run] }));
  const api = createApi({ fetchImpl });
  store.start(api);
  return { api, fetchImpl };
}

describe("RunsStore snapshot-first list", () => {
  let store: RunsStore;

  beforeEach(() => {
    vi.useFakeTimers();
    FakeSource.sources = [];
    vi.stubGlobal("EventSource", FakeSource);
    store = new RunsStore();
  });

  afterEach(() => {
    store.stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([[[]], [[run]]])("loads a healthy first snapshot (%j) with no GET /runs", async (runs) => {
    const { fetchImpl } = harness(store);
    expect(store.loaded).toBe(false);
    source().onopen?.(null);
    source().emit("snapshot", { runs });
    expect(store.runs).toEqual(runs);
    expect(store.loaded).toBe(true);
    await vi.advanceTimersByTimeAsync(SNAPSHOT_GRACE_MS);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("replaces retained state on reconnect without GET /runs", async () => {
    const { fetchImpl } = harness(store);
    const first = source();
    first.onopen?.(null);
    first.emit("snapshot", { runs: [run, other] });
    first.onerror?.(null);
    expect(store.status).toBe("reconnecting");
    expect(store.runs).toEqual([run, other]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(source()).not.toBe(first);
    source().onopen?.(null);
    source().emit("snapshot", { runs: [newer] });
    first.emit("snapshot", { runs: [run, other] }); // A frame queued on the closed source is stale.
    expect(store.runs).toEqual([newer]);
    expect(store.status).toBe("open");
    await vi.advanceTimersByTimeAsync(SNAPSHOT_GRACE_MS);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("falls back to HTTP when an open stream never delivers a valid snapshot", async () => {
    const { fetchImpl } = harness(store);
    source().onopen?.(null);
    source().emit("snapshot", { runs: [{ id: 1 }] });
    await vi.advanceTimersByTimeAsync(SNAPSHOT_GRACE_MS - 1);
    expect(store.loaded).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
      "/runs",
      expect.objectContaining({ method: "GET" }),
    );
    expect(store.runs).toEqual([run]);
    expect(store.loaded).toBe(true);
    expect(store.loading).toBe(false);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("falls back on reconnect even when the old snapshot is still visible", async () => {
    const { fetchImpl } = harness(store);
    source().onopen?.(null);
    source().emit("snapshot", { runs: [other] });
    source().onerror?.(null);
    await vi.advanceTimersByTimeAsync(1_000);
    source().onopen?.(null); // The replacement opens, but sends no snapshot.
    expect(store.runs).toEqual([other]);
    await vi.advanceTimersByTimeAsync(SNAPSHOT_GRACE_MS - 1_000);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(store.runs).toEqual([run]);
  });

  it("keeps HTTP fallback available when EventSource cannot open and retries failed reads", async () => {
    vi.stubGlobal("EventSource", undefined);
    const { fetchImpl } = harness(store);
    fetchImpl.mockRejectedValueOnce(new Error("server down"));
    await vi.advanceTimersByTimeAsync(SNAPSHOT_GRACE_MS);
    expect(store.status).toBe("reconnecting");
    expect(store.loaded).toBe(false);
    expect(store.error).toMatchObject({ code: "unreachable" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(store.runs).toEqual([run]);
    expect(store.error).toBeNull();
  });

  it("ignores an HTTP fallback response that arrives after a valid snapshot", async () => {
    const { fetchImpl } = harness(store);
    const http = Promise.withResolvers<Response>();
    fetchImpl.mockReturnValueOnce(http.promise);
    await vi.advanceTimersByTimeAsync(SNAPSHOT_GRACE_MS);
    expect(store.loading).toBe(true);
    source().onopen?.(null);
    source().emit("snapshot", { runs: [run] });
    source().emit("run", newer);
    expect(store.loading).toBe(false);
    http.resolve(Response.json({ runs: [run, other] }));
    await vi.advanceTimersByTimeAsync(0);
    expect(store.runs).toEqual([newer]);
    expect(store.loaded).toBe(true);
  });

  it("keeps a live delta when HTTP must fill in the rest of a missing snapshot", async () => {
    const { fetchImpl } = harness(store);
    const http = Promise.withResolvers<Response>();
    fetchImpl.mockReturnValueOnce(http.promise);
    source().onopen?.(null);
    await vi.advanceTimersByTimeAsync(SNAPSHOT_GRACE_MS);
    source().emit("run", newer);
    http.resolve(Response.json({ runs: [run, other] }));
    await vi.advanceTimersByTimeAsync(0);
    expect(store.runs).toEqual([newer, other]);
    expect(store.loaded).toBe(true);
  });

  it("cancels the fallback timer when stopped", async () => {
    const { fetchImpl } = harness(store);
    store.stop();
    await vi.advanceTimersByTimeAsync(SNAPSHOT_GRACE_MS);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(store.status).toBe("closed");
  });

  it("ignores a failed HTTP read from a stopped subscription after restarting", async () => {
    const { api, fetchImpl } = harness(store);
    const http = Promise.withResolvers<Response>();
    fetchImpl.mockReturnValueOnce(http.promise);
    await vi.advanceTimersByTimeAsync(SNAPSHOT_GRACE_MS);
    store.stop();
    store.start(api);
    source().onopen?.(null);
    source().emit("snapshot", { runs: [newer] });
    http.reject(new Error("late failure"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(store.error).toBeNull();
    expect(store.runs).toEqual([newer]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("still supports explicit HTTP refreshes after a healthy snapshot", async () => {
    const { api, fetchImpl } = harness(store);
    source().onopen?.(null);
    source().emit("snapshot", { runs: [other] });
    await store.load(api);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(store.runs).toEqual([run]);
  });
});
