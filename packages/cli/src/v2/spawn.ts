/**
 * Detached Argos v2 daemon launcher: the only CLI module allowed to create a process.
 *
 * On confirmed absence the auto-start client invokes the installed CLI entry in internal daemon
 * mode with a controlled environment, a bounded `--home` argument, no token on argv, no shell,
 * disconnected stdio (`ignore`) and detached process group. The child is unref'd so the calling
 * CLI can exit immediately; losers of a startup race acquire no storage and exit cleanly.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

import { ArgosV2Error } from "@thaodangspace/argos-core/v2/errors";
import { normalizeHcRoutingEnv } from "@thaodangspace/argos-core/v2/rpc";

export const V2_DAEMON_INTERNAL_SUBCOMMAND = "__serve";
export const V2_DAEMON_ENTRY_FILE = "index.js";

export interface DaemonSpawnSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly detached: true;
  readonly stdio: "ignore";
  readonly shell: false;
}

export interface DaemonSpawnOptions {
  /** Verified absolute v2 home path; passed to the child as `--home` (never a token). */
  readonly homePath: string;
  /** Parent environment to filter; defaults to `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Override Node executable (tests only). */
  readonly execPath?: string;
  /** Override installed CLI entry path (tests/embedding only). */
  readonly entryPath?: string;
}

function safeParentValue(value: string | undefined, requireAbsolute = false): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.includes("\0")) return undefined;
  if (requireAbsolute && !isAbsolute(trimmed)) return undefined;
  return trimmed;
}


/**
 * Build the exact detached daemon spawn specification. The environment is allowlisted: only
 * runtime lookup paths and locale defaults survive; every `ARGOS_*` variable (including a v2
 * token or executor secret), proxy, credential and terminal variable is stripped.
 */
export function daemonSpawnSpec(options: DaemonSpawnOptions): DaemonSpawnSpec {
  if (
    typeof options.homePath !== "string" ||
    !isAbsolute(options.homePath) ||
    options.homePath.includes("\0")
  ) {
    throw new ArgosV2Error("invalid_request", "the daemon home path must be absolute and NUL-free");
  }
  const parentEnv = options.env ?? process.env;
  const env: Record<string, string> = {
    PATH: safeParentValue(parentEnv["PATH"]) ?? "/usr/bin:/bin",
    LANG: "C",
    LC_ALL: "C",
    TZ: "UTC",
    NODE_NO_WARNINGS: "1",
    TMPDIR: safeParentValue(parentEnv["TMPDIR"], true) ?? "/tmp",
  };
  const home = safeParentValue(parentEnv["HOME"], true);
  if (home !== undefined) env["HOME"] = home;
  Object.assign(env, normalizeHcRoutingEnv(parentEnv));
  const entryPath =
    options.entryPath ?? fileURLToPath(new URL(`./${V2_DAEMON_ENTRY_FILE}`, import.meta.url));
  if (!isAbsolute(entryPath) || entryPath.includes("\0")) {
    throw new ArgosV2Error("internal_error", "the installed CLI entry path is invalid");
  }
  if (!existsSync(entryPath)) {
    throw new ArgosV2Error("daemon_unavailable", "the installed CLI entry for the daemon is unavailable");
  }
  const execPath = options.execPath ?? process.execPath;
  return {
    command: execPath,
    args: [entryPath, "daemon", V2_DAEMON_INTERNAL_SUBCOMMAND, "--home", options.homePath],
    env,
    cwd: "/",
    detached: true,
    stdio: "ignore",
    shell: false,
  };
}

/**
 * Spawn the detached internal daemon candidate. The child has no inherited terminal streams and
 * no token argument; an immediate spawn error is converted to `daemon_unavailable`.
 */
export function spawnDaemonDetached(options: DaemonSpawnOptions): { readonly pid: number | undefined } {
  const spec = daemonSpawnSpec(options);
  try {
    const child = spawn(spec.command, [...spec.args], {
      env: { ...spec.env },
      cwd: spec.cwd,
      detached: spec.detached,
      stdio: spec.stdio,
      shell: spec.shell,
    });
    child.on("error", () => {
      // A candidate that could not spawn leaves the caller's bounded readiness wait in charge.
    });
    child.unref();
    return { pid: child.pid };
  } catch (error) {
    if (error instanceof ArgosV2Error) throw error;
    throw new ArgosV2Error("daemon_unavailable", "the daemon candidate could not be spawned");
  }
}

/** Directory containing the installed development CLI entry (diagnostic helper). */
export function installedCliEntryDirectory(): string {
  return dirname(fileURLToPath(new URL(`./${V2_DAEMON_ENTRY_FILE}`, import.meta.url)));
}
