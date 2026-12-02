import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `createPaseoPort().archive` against a scripted SDK client: it archives the agent's workspace
 * (the Paseo sidebar row) only when the agent is that workspace's only live agent and the
 * workspace is not a Paseo-owned worktree; otherwise it archives the agent alone.
 */

interface SdkAgent {
  id: string;
  workspaceId: string;
  archivedAt: string | null;
}

interface Sdk {
  agents: Map<string, SdkAgent>;
  ownedWorktree: boolean;
  /** Agents whose `refresh` throws (unknown / archived mid-step). */
  missing: Set<string>;
  pageSize: number;
  workspaceError: string | null;
  workspaceArchives: string[];
  agentArchives: string[];
  listCalls: number;
}

const sdk = vi.hoisted(() => ({ current: undefined as unknown }));

vi.mock("@getpaseo/client", () => ({
  createPaseoClient: () => sdk.current,
}));

const { createPaseoPort } = await import("../../src/paseo/client.js");

function fakeClient(state: Sdk) {
  const snapshot = (agent: SdkAgent) => ({
    id: agent.id,
    provider: "claude",
    workspaceId: agent.workspaceId,
    archivedAt: agent.archivedAt,
  });
  return {
    connect: async () => undefined,
    close: async () => undefined,
    agents: {
      ref: (id: string) => ({
        refresh: async () => {
          if (state.missing.has(id)) throw new Error(`agent ${id} not found`);
          const agent = state.agents.get(id);
          if (agent === undefined) return null;
          return {
            agent: snapshot(agent),
            project: {
              projectKey: "prj_1",
              checkout: { isPaseoOwnedWorktree: state.ownedWorktree },
            },
          };
        },
        archive: async () => {
          state.agentArchives.push(id);
          const agent = state.agents.get(id);
          if (agent !== undefined) agent.archivedAt = "2026-11-21T00:00:00.000Z";
          return { archivedAt: "2026-11-21T00:00:00.000Z" };
        },
      }),
      list: async (options: { filter?: { includeArchived?: boolean }; page?: { cursor?: string } }) => {
        state.listCalls += 1;
        const live = [...state.agents.values()].filter(
          (agent) => options.filter?.includeArchived === true || agent.archivedAt === null,
        );
        const start = Number(options.page?.cursor ?? "0");
        const slice = live.slice(start, start + state.pageSize);
        const next = start + state.pageSize;
        return {
          entries: slice.map((agent) => ({ agent: snapshot(agent), project: null })),
          pageInfo: {
            hasMore: next < live.length,
            nextCursor: next < live.length ? String(next) : null,
            prevCursor: null,
          },
        };
      },
    },
    workspaces: {
      archive: async (workspaceId: string) => {
        state.workspaceArchives.push(workspaceId);
        if (state.workspaceError !== null) {
          return { requestId: "r", workspaceId, archivedAt: null, error: state.workspaceError };
        }
        for (const agent of state.agents.values()) {
          if (agent.workspaceId === workspaceId) agent.archivedAt = "2026-11-21T00:00:00.000Z";
        }
        return { requestId: "r", workspaceId, archivedAt: "2026-11-21T00:00:00.000Z", error: null };
      },
    },
  };
}

function setup(agents: readonly Omit<SdkAgent, "archivedAt">[], options: Partial<Sdk> = {}): Sdk {
  const state: Sdk = {
    agents: new Map(agents.map((agent) => [agent.id, { ...agent, archivedAt: null }])),
    ownedWorktree: false,
    missing: new Set(),
    pageSize: 200,
    workspaceError: null,
    workspaceArchives: [],
    agentArchives: [],
    listCalls: 0,
    ...options,
  };
  sdk.current = fakeClient(state);
  return state;
}

describe("Paseo client archive", () => {
  beforeEach(() => {
    sdk.current = undefined;
  });

  it("archives the workspace when the agent is its only live agent", async () => {
    const state = setup([
      { id: "argos-1", workspaceId: "wks_a" },
      { id: "other", workspaceId: "wks_b" },
    ]);
    await createPaseoPort({ url: "ws://fake" }).archive("argos-1");
    expect(state.workspaceArchives).toEqual(["wks_a"]);
    expect(state.agentArchives).toEqual([]);
    expect(state.agents.get("argos-1")?.archivedAt).not.toBeNull();
    expect(state.agents.get("other")?.archivedAt).toBeNull();
  });

  it("archives only the agent when another live agent shares the workspace", async () => {
    const state = setup([
      { id: "argos-1", workspaceId: "wks_a" },
      { id: "person", workspaceId: "wks_a" },
    ]);
    await createPaseoPort({ url: "ws://fake" }).archive("argos-1");
    expect(state.workspaceArchives).toEqual([]);
    expect(state.agentArchives).toEqual(["argos-1"]);
    expect(state.agents.get("person")?.archivedAt).toBeNull();
  });

  it("finds a live sibling on a later page", async () => {
    const state = setup(
      [
        { id: "argos-1", workspaceId: "wks_a" },
        { id: "x1", workspaceId: "wks_x" },
        { id: "x2", workspaceId: "wks_x" },
        { id: "person", workspaceId: "wks_a" },
      ],
      { pageSize: 2 },
    );
    await createPaseoPort({ url: "ws://fake" }).archive("argos-1");
    expect(state.listCalls).toBe(2);
    expect(state.workspaceArchives).toEqual([]);
    expect(state.agentArchives).toEqual(["argos-1"]);
  });

  it("never archives a Paseo-owned worktree workspace", async () => {
    const state = setup([{ id: "argos-1", workspaceId: "wks_a" }], { ownedWorktree: true });
    await createPaseoPort({ url: "ws://fake" }).archive("argos-1");
    expect(state.workspaceArchives).toEqual([]);
    expect(state.agentArchives).toEqual(["argos-1"]);
  });

  it("falls back to the agent when the workspace archive reports an error", async () => {
    const state = setup([{ id: "argos-1", workspaceId: "wks_a" }], { workspaceError: "busy" });
    await createPaseoPort({ url: "ws://fake" }).archive("argos-1");
    expect(state.workspaceArchives).toEqual(["wks_a"]);
    expect(state.agentArchives).toEqual(["argos-1"]);
  });

  it("archives the agent alone when it cannot be refreshed", async () => {
    const state = setup([{ id: "argos-1", workspaceId: "wks_a" }], { missing: new Set(["argos-1"]) });
    await createPaseoPort({ url: "ws://fake" }).archive("argos-1");
    expect(state.workspaceArchives).toEqual([]);
    expect(state.agentArchives).toEqual(["argos-1"]);
  });
});
