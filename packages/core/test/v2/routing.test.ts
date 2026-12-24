/**
 * Focused Phase 11 routing isolation regressions: explicit hc routing is validated before any
 * spawn or probe, and malformed/empty routing never silently retargets a default core.
 */

import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ArgosV2Error } from "../../src/v2/errors.js";
import { normalizeHcRoutingEnv } from "../../src/v2/routing.js";
import { startDaemonOwner } from "../../src/v2/daemon/owner.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "argos-v2-routing-"));
  chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Argos v2 hc routing validation", () => {
  it("forwards only valid explicit routing variables and refuses malformed or empty values", () => {
    expect(normalizeHcRoutingEnv({})).toEqual({});
    expect(
      normalizeHcRoutingEnv({
        HC_SOCKET: "/tmp/private-hc.sock",
        XDG_RUNTIME_DIR: "/tmp/private-run",
        XDG_CONFIG_HOME: "/tmp/private-config",
        XDG_STATE_HOME: "/tmp/private-state",
        XDG_DATA_HOME: "/tmp/private-data",
        XDG_CACHE_HOME: "/tmp/private-cache",
        HC_SESSION: "argos-test",
        OTHER: "ignored",
      }),
    ).toEqual({
      HC_SOCKET: "/tmp/private-hc.sock",
      XDG_RUNTIME_DIR: "/tmp/private-run",
      XDG_CONFIG_HOME: "/tmp/private-config",
      XDG_STATE_HOME: "/tmp/private-state",
      XDG_DATA_HOME: "/tmp/private-data",
      XDG_CACHE_HOME: "/tmp/private-cache",
      HC_SESSION: "argos-test",
    });

    for (const invalid of [
      { HC_SOCKET: "" },
      { HC_SOCKET: "   " },
      { HC_SOCKET: "relative.sock" },
      { HC_SOCKET: "/tmp/bad\0path" },
      { HC_SOCKET: " /tmp/padded.sock" },
      { XDG_RUNTIME_DIR: "" },
      { XDG_STATE_HOME: "relative/state" },
      { XDG_CONFIG_HOME: " /tmp/config" },
      { HC_SESSION: "" },
      { HC_SESSION: "   " },
      { HC_SESSION: "bad/session" },
      { HC_SESSION: " padded " },
    ] as const) {
      expect(
        () => normalizeHcRoutingEnv(invalid),
        JSON.stringify(invalid),
      ).toThrowError(expect.objectContaining({ code: "invalid_request" }));
    }
  });

  it("refuses malformed routing in the daemon owner before creating a home or probing a core", async () => {
    const base = makeTempDir();
    const home = join(base, "home");
    const result = await startDaemonOwner({
      home,
      env: { HOME: base, ARGOS_V2_HOME: home, HC_SOCKET: "" },
      clock: { now: () => 1 },
      openHost: async () => {
        throw new ArgosV2Error("internal_error", "openHost must not be called for invalid routing");
      },
    });
    expect(result).toEqual({
      kind: "refused",
      error: { code: "invalid_request", message: expect.any(String) },
    });
    expect(existsSync(home)).toBe(false);
    expect(readdirSync(base)).toEqual([]);
  });
});
