/**
 * FR10.4: `argos serve` prints exactly one stderr line per fire outcome.
 *
 * The formatter is pure, so this test pins the shape without starting a server: the schedule id,
 * the ISO fire time, the status, and then either the run the fire started or the error code that
 * refused it. An input value never appears — the event carries none, and nothing here reads one.
 */

import { describe, expect, it } from "vitest";

import { type HcClient } from "@thaodangspace/argos-core/hc";
import { RexCatalog, RexTransportError, RexUnavailableError } from "@thaodangspace/argos-core/rex";

import {
  buildHcRegistration,
  buildRexRegistration,
  formatExecutorLine,
  formatScheduleFireLine,
  probeRex,
  resolveDefaultExecutor,
  rexInfo,
  shouldProbeHc,
  shouldProbeRex,
  type ScheduleFireEvent,
} from "../src/commands/serve.js";
import { runCli } from "../src/main.js";
import { capture, makeTempHome, withEnv } from "./support/cli.js";
import {
  HC_EXECUTOR,
  PASEO_EXECUTOR,
  REX_EXECUTOR,
  SCHEDULE_ID,
  SCHEDULE_SUMMARY,
} from "./support/fixtures.js";

const fireAt = Date.parse("2026-11-12T07:00:00.000Z");
const iso = "2026-11-12T07:00:00.000Z";

/** FR20: the welcome a Rex server answers, as `probeRex` keeps it for `/info`. */
const REX_HELLO = {
  protocol: "rex.control.v1",
  api_revision: 24,
  api_server_revision: 24,
  limits: { max_message_bytes: 1024 },
  client: null,
};

describe("argos serve fire line (FR10.4)", () => {
  it("prints the schedule, the ISO fire time, the status, and the started run", () => {
    const event: ScheduleFireEvent = {
      scheduleId: SCHEDULE_ID,
      fireAt,
      status: "started",
      runId: "01JABCDEF",
    };
    const line = formatScheduleFireLine(event);
    expect(line).toContain(event.scheduleId);
    expect(line).toContain(iso);
    expect(line).toContain("started");
    expect(line).toContain("01JABCDEF");
    expect(line).toBe(`[argos] schedule nightly ${iso} started run 01JABCDEF\n`);
  });

  it("names the error code of a refusal", () => {
    expect(
      formatScheduleFireLine({
        scheduleId: SCHEDULE_ID,
        fireAt,
        status: "refused",
        errorCode: "model_unavailable",
      }),
    ).toBe(`[argos] schedule nightly ${iso} refused model_unavailable\n`);
  });

  it("names the live run of a skipped overlap", () => {
    expect(
      formatScheduleFireLine({
        scheduleId: SCHEDULE_ID,
        fireAt,
        status: "skipped_overlap",
        runId: "run-1",
      }),
    ).toBe(`[argos] schedule nightly ${iso} skipped_overlap run run-1\n`);
  });

  it("summarizes a missed fire with its count", () => {
    expect(
      formatScheduleFireLine({ scheduleId: SCHEDULE_ID, fireAt, status: "missed", count: 3 }),
    ).toBe(`[argos] schedule nightly ${iso} missed 3\n`);
  });

  it("contains no input value", () => {
    const line = formatScheduleFireLine({
      scheduleId: SCHEDULE_ID,
      fireAt,
      status: "started",
      runId: "run-1",
    });
    for (const value of Object.values(SCHEDULE_SUMMARY.inputs)) {
      expect(line).not.toContain(String(value));
    }
    for (const name of Object.keys(SCHEDULE_SUMMARY.inputs)) {
      expect(line).not.toContain(name);
    }
  });
});

describe("argos serve executor startup (FR9, FR16, FR20)", () => {
  it("prints one line naming the registry and the default", () => {
    // Registry order is `hc`, `rex`, `paseo` (FR1), so the line reads the same way a fresh server
    // prints it once all three adapters answered.
    expect(formatExecutorLine([HC_EXECUTOR, REX_EXECUTOR, PASEO_EXECUTOR])).toBe(
      "[argos] executors: hc, rex, paseo (default)\n",
    );
    // The default is whatever the server resolved, never hard-coded to paseo.
    expect(
      formatExecutorLine([
        { ...HC_EXECUTOR, default: true },
        REX_EXECUTOR,
        { ...PASEO_EXECUTOR, default: false },
      ]),
    ).toBe("[argos] executors: hc (default), rex, paseo\n");
    // A failed rex probe simply omits the id; the line is still one line, default marked.
    expect(
      formatExecutorLine([
        { ...HC_EXECUTOR, default: true },
        { ...PASEO_EXECUTOR, default: false },
      ]),
    ).toBe("[argos] executors: hc (default), paseo\n");
    expect(formatExecutorLine([])).toBe("[argos] executors: (none)\n");
  });

  it("prefers hc, falls back to paseo, and never rewrites an operator's choice", () => {
    // No flag/env: `hc` is the preferred substrate once its adapter registered...
    expect(resolveDefaultExecutor(undefined, true)).toBe("hc");
    // ...and a server whose core probe failed starts on the entry the registry always carries.
    expect(resolveDefaultExecutor(undefined, false)).toBe("paseo");
    // `rex` is a peer substrate, never the preference: registering it changes nothing here.
    expect(resolveDefaultExecutor(undefined, true)).not.toBe("rex");
    // An explicit choice is returned verbatim: `ArgosHost.open` refuses an unregistered one.
    expect(resolveDefaultExecutor("paseo", true)).toBe("paseo");
    expect(resolveDefaultExecutor("hc", false)).toBe("hc");
    expect(resolveDefaultExecutor("rex", true)).toBe("rex");
  });

  it("probes herdr-core only on a server that is not test-only", async () => {
    // The real path: no test executor was selected (an empty value is no selection).
    expect(shouldProbeHc({})).toBe(true);
    expect(shouldProbeHc({ ARGOS_FAKE_EXECUTOR: "" })).toBe(true);
    // Any fake selection is hermetic — including a fake that is another substrate entirely, so a
    // `ARGOS_FAKE_EXECUTOR=rex` server can never have a real core become its default.
    expect(shouldProbeHc({ ARGOS_FAKE_PASEO: "1" })).toBe(false);
    expect(shouldProbeHc({ ARGOS_FAKE_EXECUTOR: "hc" })).toBe(false);
    expect(shouldProbeHc({ ARGOS_FAKE_EXECUTOR: "rex" })).toBe(false);
    expect(shouldProbeHc({ ARGOS_FAKE_PASEO: "1", ARGOS_FAKE_EXECUTOR: "rex" })).toBe(false);

    const home = makeTempHome();
    const restore = withEnv({ ARGOS_FAKE_EXECUTOR: "rex", ARGOS_FAKE_REX_DIR: home.home });
    let probes = 0;
    try {
      const captured = capture();
      // A factory that refuses is the proof that no probe was attempted: it is never called.
      const hc = await buildHcRegistration(home.home, captured.io, () => {
        probes += 1;
        throw new Error("a test-only server must not probe herdr-core");
      });
      expect(hc).toBeUndefined();
      expect(probes).toBe(0);
      expect(captured.stderr()).toBe("");
      // So the registry is the selected fake plus `paseo`, and nothing is marked `hc (default)`.
      expect(
        formatExecutorLine([
          { ...REX_EXECUTOR, default: false },
          { ...PASEO_EXECUTOR, default: true },
        ]),
      ).toBe("[argos] executors: rex, paseo (default)\n");
    } finally {
      restore();
      home.cleanup();
    }
  });

  it("still probes a real core when no test executor was selected", async () => {
    const home = makeTempHome();
    // Empty means unset: neither the Paseo fake nor a fake substrate is selected.
    const restore = withEnv({ ARGOS_FAKE_EXECUTOR: "", ARGOS_FAKE_PASEO: "" });
    let probes = 0;
    try {
      const captured = capture();
      const hc = await buildHcRegistration(home.home, captured.io, () => {
        probes += 1;
        return {
          hello: async () => {
            throw new Error("no herdr-core on this machine");
          },
          serverStatus: async () => {
            throw new Error("must not be called");
          },
          templatesList: async () => {
            throw new Error("must not be called");
          },
          close: async () => undefined,
        } as unknown as HcClient;
      });
      // The guard is what skips the probe, not an unconditional skip: the real path still tries.
      expect(probes).toBe(1);
      expect(hc).toBeUndefined();
      expect(captured.stderr()).toContain("herdr-core is not available");
    } finally {
      restore();
      home.cleanup();
    }
  });

  it("only probes rex on a server that is not test-only", () => {
    // The real path: no test executor was selected.
    expect(shouldProbeRex({})).toBe(true);
    // A test-only server is hermetic, exactly as `hc` is under the Paseo fake.
    expect(shouldProbeRex({ ARGOS_FAKE_PASEO: "1" })).toBe(false);
    expect(shouldProbeRex({ ARGOS_FAKE_EXECUTOR: "hc" })).toBe(false);
    expect(shouldProbeRex({ ARGOS_FAKE_EXECUTOR: "" })).toBe(true);
    // Both fakes on: still nothing to probe.
    expect(shouldProbeRex({ ARGOS_FAKE_PASEO: "1", ARGOS_FAKE_EXECUTOR: "hc" })).toBe(false);
  });

  it("registers rex only when hello and server.version both answer", async () => {
    const captured = capture();
    const calls: string[] = [];
    const probe = await probeRex(captured.io, {
      hello: async () => {
        calls.push("hello");
        return {
          protocol: "rex.control.v1",
          api_revision: 24,
          api_server_revision: 24,
          limits: { max_message_bytes: 1024 },
          client: null,
        };
      },
      serverVersion: async () => {
        calls.push("server.version");
        return {
          rex_version: "0.1.0-preview.25",
          platform: "darwin",
          commit: null,
          built_at: null,
          dirty: false,
          api_revision: 24,
          api_min_revision: 1,
        };
      },
      close: async () => {
        calls.push("close");
      },
    });
    expect(probe?.version).toBe("0.1.0-preview.25");
    // FR20: the welcome keeps both numbers for `/info` — no second call to learn them.
    expect(probe?.hello.api_revision).toBe(24);
    expect(probe?.hello.api_server_revision).toBe(24);
    // Exactly the two probe calls: the client stays open for the step executor.
    expect(calls).toEqual(["hello", "server.version"]);
    expect(captured.stderr()).toBe("");
  });

  it("refuses a rex server with one value-free warning and closes the client", async () => {
    const captured = capture();
    let closed = 0;
    const reason = new RexTransportError(
      "cannot reach the rex server at unix /tmp/secret/server.sock: ECONNREFUSED",
      {
        endpoint: "unix /tmp/secret/server.sock",
        cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
      },
    );
    const version = await probeRex(captured.io, {
      hello: async () => {
        throw reason;
      },
      serverVersion: async () => {
        throw new Error("must not be called");
      },
      close: async () => {
        closed += 1;
      },
    });
    expect(version).toBeUndefined();
    expect(closed).toBe(1);
    // Exactly one line, naming the id and the reason…
    expect(captured.stderr()).toBe(
      "[argos] warning: the rex server is not available (ECONNREFUSED); the rex executor is not registered\n",
    );
    // …never the resolved endpoint, a path, or a token.
    expect(captured.stderr()).not.toContain("/tmp/secret");
    expect(captured.stderr()).not.toContain("server.sock");
  });

  it("reports an unsupported revision by its own sentence, and closes the client", async () => {
    const captured = capture();
    let closed = 0;
    const version = await probeRex(captured.io, {
      hello: async () => {
        throw new RexUnavailableError(
          "the rex server api_revision 25 is outside the range argos supports (api_revision 1-24)",
          { serverRevision: 25, serverProtocol: "rex.control.v1" },
        );
      },
      serverVersion: async () => {
        throw new Error("must not be called");
      },
      close: async () => {
        closed += 1;
      },
    });
    expect(version).toBeUndefined();
    expect(closed).toBe(1);
    expect(captured.stderr()).toBe(
      "[argos] warning: the rex server is not available (the rex server api_revision 25 is outside the range argos supports (api_revision 1-24)); the rex executor is not registered\n",
    );
  });

  it("treats an unusable rex endpoint as one warning, never a startup failure", async () => {
    const home = makeTempHome();
    const restore = withEnv({ ARGOS_REX_SERVER: "bogus" });
    try {
      const captured = capture();
      const registration = await buildRexRegistration(home.home, captured.io);
      expect(registration).toBeUndefined();
      // No socket was opened: resolving the endpoint refused the value before any connection.
      expect(captured.stderr()).toBe(
        "[argos] warning: the rex server is not available (cannot reach the rex endpoint); the rex executor is not registered\n",
      );
    } finally {
      restore();
      home.cleanup();
    }
  });

  it("publishes the version, its revisions, and a sorted, capped agent roster in /info (FR12/FR16/FR20)", () => {
    const roster = Array.from(
      { length: 101 },
      (_unused, index) => `rex/a${String(100 - index).padStart(3, "0")}`,
    );
    const catalog = RexCatalog.fromAgents(
      roster.map((target) => ({
        name: target.slice("rex/".length),
        argv: ["agent"],
        input: "terminal" as const,
      })),
    );
    const probe = { version: "0.1.0-preview.25", hello: REX_HELLO };
    const info = rexInfo(probe, catalog);
    expect(info).toMatchObject({ reachable: true, version: "0.1.0-preview.25" });
    // FR20: `api` is the revision calls are made with, `server` the server's own newest.
    expect(info.revisions).toEqual({ api: 24, server: 24 });
    // Sorted and capped where it is built (D6), so a consumer never has to re-sort or truncate.
    expect(info.templates).toHaveLength(100);
    expect(info.templates).toEqual([...roster].sort().slice(0, 100));
    // An empty version is omitted rather than published as an empty string (the schema forbids it);
    // the revisions are always there once the welcome answered.
    expect(rexInfo({ version: "", hello: REX_HELLO }, RexCatalog.empty())).toEqual({
      reachable: true,
      revisions: { api: 24, server: 24 },
      templates: [],
    });
  });

  it("refuses an unknown --default-executor before opening anything", async () => {
    const home = makeTempHome();
    const restore = withEnv({ ARGOS_HOME: home.home, ARGOS_FAKE_PASEO: "1" });
    try {
      const captured = capture();
      const code = await runCli(
        ["serve", "--default-executor", "nope", "--json", "--home", home.home],
        captured.io,
      );
      expect(code).toBe(1);
      expect(captured.stderr()).toContain("--default-executor");
      expect(captured.stderr()).toContain("hc, rex, paseo");
      // Nothing was served, so stdout stayed empty.
      expect(captured.stdout()).toBe("");
    } finally {
      restore();
      home.cleanup();
    }
  });

  it("refuses a known executor this build does not register", async () => {
    const home = makeTempHome();
    const restore = withEnv({ ARGOS_HOME: home.home, ARGOS_FAKE_PASEO: "1" });
    try {
      const captured = capture();
      // A test-only Paseo server registers nothing else: `rex` is a known id, but not here.
      const code = await runCli(
        ["serve", "--default-executor", "rex", "--json", "--home", home.home],
        captured.io,
      );
      expect(code).toBe(1);
      expect(captured.stderr()).toContain("executor_unavailable");
      expect(captured.stderr()).toContain("default executor");
      expect(captured.stderr()).toContain('\\"rex\\"');
      expect(captured.stderr()).toContain("registered executors: paseo");
      expect(captured.stdout()).toBe("");
      // A known-but-unregistered id is not the unknown-id path: no "is unknown" marker.
      expect(captured.stderr()).not.toContain("is unknown");
    } finally {
      restore();
      home.cleanup();
    }
  });
});
