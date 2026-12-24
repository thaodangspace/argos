/**
 * Process- and socket-free Phase 8 CLI/unit suite: pure daemon lifecycle with a controlled clock,
 * stalled/stale idle serialization, passive CLI status/stop argument handling on a missing home,
 * and the detached spawn specification. Real sockets, owners, lock processes, reconnect servers
 * and detached processes live in the separate E2E suite
 * (`packages/core/test/e2e/v2/daemon.test.ts`).
 */

import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  DaemonLifecycle,
  V2_DAEMON_IDLE_EXIT_MS,
  type DaemonClock,
  type DaemonDrainReason,
} from "@thaodangspace/argos-core/v2/daemon";

import { runV2Cli } from "../../src/v2/index.js";
import { daemonSpawnSpec } from "../../src/v2/spawn.js";
import type { V2CliIo } from "../../src/v2/validate.js";

const tempRoots: string[] = [];

function makeTempRoot(): string {
  const root = mkdtempSync(join("/tmp", "argos-v2-k-"));
  chmodSync(root, 0o700);
  tempRoots.push(root);
  return root;
}

function testEnv(base: string, home: string): NodeJS.ProcessEnv {
  return {
    HOME: base,
    ARGOS_V2_HOME: home,
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    LANG: "C",
    LC_ALL: "C",
    TZ: "UTC",
    HC_SOCKET: join(base, "private-hc", "absent.sock"),
  };
}

function captureIo(): { io: V2CliIo; stdout: string; stderr: string } {
  const state = { stdout: "", stderr: "" };
  return {
    io: {
      stdout: (text) => {
        state.stdout += text;
      },
      stderr: (text) => {
        state.stderr += text;
      },
    },
    get stdout() {
      return state.stdout;
    },
    get stderr() {
      return state.stderr;
    },
  };
}

class ControlledClock implements DaemonClock {
  #now = 1_700_000_000_000;
  #sequence = 0;
  #timers: Array<{
    readonly due: number;
    readonly order: number;
    readonly callback: () => void;
    cancelled: boolean;
  }> = [];

  now(): number {
    return this.#now;
  }

  setTimer(
    callback: () => void,
    delayMs: number,
    _options: { readonly background: boolean },
  ): () => void {
    this.#sequence += 1;
    const timer = {
      due: this.#now + delayMs,
      order: this.#sequence,
      callback,
      cancelled: false,
    };
    this.#timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  }

  pendingTimers(): number {
    return this.#timers.filter((timer) => !timer.cancelled).length;
  }

  advance(ms: number): void {
    this.#now += ms;
    for (;;) {
      const due = this.#timers
        .filter((timer) => !timer.cancelled && timer.due <= this.#now)
        .sort((left, right) => left.due - right.due || left.order - right.order)[0];
      if (due === undefined) return;
      this.#timers = this.#timers.filter((timer) => timer !== due);
      if (!due.cancelled) due.callback();
    }
  }
}

async function flushAsync(rounds = 8): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  resolve(value: T): void;
} {
  let resolvePromise: ((value: T) => void) | undefined;
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve;
  });
  return {
    promise,
    resolve: (value) => resolvePromise?.(value),
  };
}

function makeLifecycle(
  clock: ControlledClock,
  options: {
    readonly idleExitMs?: number;
    readonly isActiveWork?: () => boolean | Promise<boolean>;
  } = {},
): { readonly lifecycle: DaemonLifecycle; readonly drains: DaemonDrainReason[] } {
  const drains: DaemonDrainReason[] = [];
  const lifecycle = new DaemonLifecycle({
    clock,
    ...(options.idleExitMs === undefined ? {} : { idleExitMs: options.idleExitMs }),
    isActiveWork: options.isActiveWork ?? (() => false),
    onDrain: (reason) => {
      drains.push(reason);
    },
  });
  return { lifecycle, drains };
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("v2 daemon lifecycle with controlled clock", () => {
  it("uses a five-minute default grace and drains only after it fully elapses", async () => {
    expect(V2_DAEMON_IDLE_EXIT_MS).toBe(5 * 60 * 1000);
    const clock = new ControlledClock();
    const { lifecycle, drains } = makeLifecycle(clock);
    lifecycle.markReady();
    expect(lifecycle.idleExitMs).toBe(5 * 60 * 1000);
    clock.advance(5 * 60 * 1000 - 1);
    await flushAsync();
    expect(drains).toEqual([]);
    expect(lifecycle.ready).toBe(true);
    clock.advance(1);
    await flushAsync();
    expect(drains).toEqual(["idle"]);
    expect(lifecycle.draining).toBe(true);
  });

  it("keeps the owner alive for attached clients and resets the full grace after disconnect", async () => {
    const clock = new ControlledClock();
    const { lifecycle, drains } = makeLifecycle(clock, { idleExitMs: 1_000 });
    lifecycle.markReady();
    const detach = lifecycle.attachClient();
    expect(lifecycle.clients).toBe(1);
    clock.advance(60_000);
    await flushAsync();
    expect(drains).toEqual([]);
    detach();
    expect(lifecycle.clients).toBe(0);
    clock.advance(999);
    await flushAsync();
    expect(drains).toEqual([]);
    clock.advance(1);
    await flushAsync();
    expect(drains).toEqual(["idle"]);
  });

  it("keeps active work from draining and resets the full grace after work changes", async () => {
    const clock = new ControlledClock();
    let active = true;
    const { lifecycle, drains } = makeLifecycle(clock, {
      idleExitMs: 1_000,
      isActiveWork: async () => active,
    });
    lifecycle.markReady();
    clock.advance(1_000);
    await flushAsync();
    expect(drains).toEqual([]);
    clock.advance(10_000);
    await flushAsync();
    expect(drains).toEqual([]);
    active = false;
    lifecycle.notifyWorkChanged();
    clock.advance(999);
    await flushAsync();
    expect(drains).toEqual([]);
    clock.advance(1);
    await flushAsync();
    expect(drains).toEqual(["idle"]);
  });

  it("resets the timer when work changes while the grace timer is armed", async () => {
    const clock = new ControlledClock();
    const { lifecycle, drains } = makeLifecycle(clock, { idleExitMs: 1_000 });
    lifecycle.markReady();
    clock.advance(2_000);
    await flushAsync();
    // The first idle check was due but notifyWorkChanged below starts a fresh full grace.
    const clock2 = new ControlledClock();
    const { lifecycle: lifecycle2, drains: drains2 } = makeLifecycle(clock2, { idleExitMs: 1_000 });
    lifecycle2.markReady();
    clock2.advance(600);
    lifecycle2.notifyWorkChanged();
    clock2.advance(999);
    await flushAsync();
    expect(drains2).toEqual([]);
    clock2.advance(1);
    await flushAsync();
    expect(drains2).toEqual(["idle"]);
    expect(drains).toEqual(["idle"]);
  });

  it("invalidates a stale idle check when admission finishes while active lookup is pending", async () => {
    const clock = new ControlledClock();
    const activeLookup = deferred<boolean>();
    let lookups = 0;
    const { lifecycle, drains } = makeLifecycle(clock, {
      idleExitMs: 1_000,
      isActiveWork: () => {
        lookups += 1;
        if (lookups === 1) return activeLookup.promise;
        return false;
      },
    });
    lifecycle.markReady();
    clock.advance(1_000);
    await flushAsync();
    expect(lookups).toBe(1);
    // Admission and completion cross the in-flight check.
    const finish = lifecycle.beginRequest({ work: true });
    expect(lifecycle.inFlight).toBe(1);
    finish();
    expect(lifecycle.inFlight).toBe(0);
    activeLookup.resolve(false);
    await flushAsync();
    // The stale result must not drain: a fresh full grace period starts from the last activity.
    expect(drains).toEqual([]);
    clock.advance(999);
    await flushAsync();
    expect(drains).toEqual([]);
    clock.advance(1);
    await flushAsync();
    expect(drains).toEqual(["idle"]);
  });

  it("invalidates a stale idle check when admission is still in flight at resolution", async () => {
    const clock = new ControlledClock();
    const activeLookup = deferred<boolean>();
    let lookups = 0;
    const { lifecycle, drains } = makeLifecycle(clock, {
      idleExitMs: 1_000,
      isActiveWork: () => {
        lookups += 1;
        if (lookups === 1) return activeLookup.promise;
        return false;
      },
    });
    lifecycle.markReady();
    clock.advance(1_000);
    await flushAsync();
    const finish = lifecycle.beginRequest({ work: true });
    activeLookup.resolve(false);
    await flushAsync();
    expect(drains).toEqual([]);
    finish();
    // The grace starts when the in-flight admission finishes.
    clock.advance(999);
    await flushAsync();
    expect(drains).toEqual([]);
    clock.advance(1);
    await flushAsync();
    expect(drains).toEqual(["idle"]);
  });

  it("invalidates a stale idle check when a client attaches and disconnects across it", async () => {
    const clock = new ControlledClock();
    const activeLookup = deferred<boolean>();
    let lookups = 0;
    const { lifecycle, drains } = makeLifecycle(clock, {
      idleExitMs: 1_000,
      isActiveWork: () => {
        lookups += 1;
        if (lookups === 1) return activeLookup.promise;
        return false;
      },
    });
    lifecycle.markReady();
    clock.advance(1_000);
    await flushAsync();
    const detach = lifecycle.attachClient();
    detach();
    expect(lifecycle.clients).toBe(0);
    activeLookup.resolve(false);
    await flushAsync();
    expect(drains).toEqual([]);
    clock.advance(999);
    await flushAsync();
    expect(drains).toEqual([]);
    clock.advance(1);
    await flushAsync();
    expect(drains).toEqual(["idle"]);
  });

  it("refuses new work while draining but lets accepted work finish before drain resolves", async () => {
    const clock = new ControlledClock();
    const { lifecycle } = makeLifecycle(clock, { idleExitMs: 1_000 });
    lifecycle.markReady();
    const finish = lifecycle.beginRequest({ work: true });
    lifecycle.beginStop();
    expect(lifecycle.draining).toBe(true);
    expect(() => lifecycle.beginRequest({ work: true })).toThrowError(
      expect.objectContaining({ code: "lock_unavailable" }),
    );
    // Non-work requests are still admitted while draining.
    const nonWorkFinish = lifecycle.beginRequest({ work: false });
    let drained = false;
    const drainedPromise = lifecycle.whenDrained().then(() => {
      drained = true;
    });
    await flushAsync();
    expect(drained).toBe(false);
    nonWorkFinish();
    await flushAsync();
    expect(drained).toBe(false);
    finish();
    await drainedPromise;
    expect(drained).toBe(true);
  });
});

describe("v2 daemon passive CLI and detached spawn specification", () => {
  it("keeps passive status and stop from creating or starting a missing home", async () => {
    const base = makeTempRoot();
    const home = join(base, "home");
    const env = testEnv(base, home);
    const statusIo = captureIo();
    expect(await runV2Cli(["daemon", "status", "--json"], statusIo.io, { env })).toBe(0);
    const statusJson = JSON.parse(statusIo.stdout) as Record<string, unknown>;
    expect(statusJson["running"]).toBe(false);
    expect(existsSync(home)).toBe(false);
    expect(readdirSync(base)).toEqual([]);

    const stopIo = captureIo();
    expect(await runV2Cli(["daemon", "stop", "--json"], stopIo.io, { env })).toBe(0);
    const stopJson = JSON.parse(stopIo.stdout) as Record<string, unknown>;
    expect(stopJson["running"]).toBe(false);
    expect(stopJson["stopped"]).toBe(false);
    expect(existsSync(home)).toBe(false);
    expect(readdirSync(base)).toEqual([]);

    const helpIo = captureIo();
    expect(await runV2Cli(["daemon", "--help"], helpIo.io, { env })).toBe(0);
    expect(helpIo.stdout).toContain("argos daemon start");
    const badIo = captureIo();
    expect(await runV2Cli(["daemon", "status", "--bad", "--json"], badIo.io, { env })).toBe(2);
    expect(badIo.stderr).toContain("invalid_request");
    const badSubIo = captureIo();
    expect(await runV2Cli(["daemon", "bogus", "--json"], badSubIo.io, { env })).toBe(2);
    expect((JSON.parse(badSubIo.stdout) as Record<string, unknown>)["code"]).toBe("invalid_request");
    expect(existsSync(home)).toBe(false);
    expect(readdirSync(base)).toEqual([]);
  });

  it("builds a detached spawn spec with no token on argv and a stripped environment", () => {
    const base = makeTempRoot();
    const home = join(base, "home");
    const spec = daemonSpawnSpec({
      homePath: home,
      env: {
        PATH: "/custom/bin:/usr/bin",
        HOME: base,
        TMPDIR: "/tmp",
        LANG: "en_US.UTF-8",
        HC_SOCKET: join(base, "private-hc", "operator.sock"),
        XDG_RUNTIME_DIR: join(base, "private-xdg", "run"),
        HC_SESSION: "private-session",
        ARGOS_V2_HOME: home,
        ARGOS_HOME: "/tmp/v1-home",
        ARGOS_PASEO_PASSWORD: "synthetic-secret",
        HTTP_PROXY: "http://proxy.invalid",
        TERM: "xterm-256color",
      },
      entryPath: fileURLToPath(import.meta.url),
      execPath: "/usr/bin/node",
    });
    expect(spec.detached).toBe(true);
    expect(spec.stdio).toBe("ignore");
    expect(spec.shell).toBe(false);
    expect(spec.cwd).toBe("/");
    expect(spec.command).toBe("/usr/bin/node");
    expect(spec.args).toEqual([
      fileURLToPath(import.meta.url),
      "daemon",
      "__serve",
      "--home",
      home,
    ]);
    expect(spec.args.join(" ")).not.toContain("synthetic-secret");
    expect(spec.env["PATH"]).toBe("/custom/bin:/usr/bin");
    expect(spec.env["HOME"]).toBe(base);
    expect(spec.env["TMPDIR"]).toBe("/tmp");
    expect(spec.env["LANG"]).toBe("C");
    expect(spec.env["LC_ALL"]).toBe("C");
    expect(spec.env["TZ"]).toBe("UTC");
    expect(spec.env["HC_SOCKET"]).toBe(join(base, "private-hc", "operator.sock"));
    expect(spec.env["XDG_RUNTIME_DIR"]).toBe(join(base, "private-xdg", "run"));
    expect(spec.env["HC_SESSION"]).toBe("private-session");
    expect(Object.keys(spec.env).some((key) => key.startsWith("ARGOS_"))).toBe(false);
    expect(spec.env["ARGOS_PASEO_PASSWORD"]).toBeUndefined();
    expect(spec.env["HTTP_PROXY"]).toBeUndefined();
    expect(spec.env["TERM"]).toBeUndefined();
    expect(() => daemonSpawnSpec({ homePath: "relative/home", entryPath: fileURLToPath(import.meta.url) })).toThrowError(
      expect.objectContaining({ code: "invalid_request" }),
    );
    for (const invalid of [
      { HC_SOCKET: "" },
      { HC_SOCKET: "   " },
      { HC_SOCKET: "relative.sock" },
      { HC_SOCKET: `${base}/bad\0path` },
      { HC_SOCKET: ` ${base}/padded.sock` },
      { XDG_RUNTIME_DIR: "" },
      { XDG_CONFIG_HOME: "relative/config" },
      { HC_SESSION: "" },
      { HC_SESSION: "bad/session" },
      { HC_SESSION: " padded " },
    ] as const) {
      expect(
        () =>
          daemonSpawnSpec({
            homePath: home,
            env: { PATH: "/usr/bin:/bin", HOME: base, ...invalid },
            entryPath: fileURLToPath(import.meta.url),
            execPath: "/usr/bin/node",
          }),
        JSON.stringify(invalid),
      ).toThrowError(expect.objectContaining({ code: "invalid_request" }));
    }
  });

  it("refuses malformed or empty hc routing before spawning or creating a home", async () => {
    const base = makeTempRoot();
    const home = join(base, "home");
    const io = captureIo();
    const env = {
      ...testEnv(base, home),
      HC_SOCKET: "",
    };
    expect(await runV2Cli(["daemon", "start", "--home", home, "--json"], io.io, { env })).toBe(2);
    expect((JSON.parse(io.stdout) as Record<string, unknown>)["code"]).toBe("invalid_request");
    expect(existsSync(home)).toBe(false);
    expect(readdirSync(base)).toEqual([]);
  });
});
