/**
 * Argos v2 private daemon endpoint layout, bounded Unix socket paths, stale endpoint inspection
 * and atomic endpoint metadata. All files live inside the verified private v2 home; metadata is
 * diagnostic only and never contains the per-home token.
 */

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";

import { ArgosV2Error } from "../errors.js";
import type { V2HomeIdentity } from "../home.js";

export const V2_DAEMON_SOCKET_FILE = "daemon.sock";
// Deliberately not `token` or `serve.pid`: those names are reserved v1 state markers that the
// private v2 home namespace refuses (see home.ts), so the per-home daemon credential is separate.
export const V2_DAEMON_TOKEN_FILE = "daemon.token";
export const V2_DAEMON_METADATA_FILE = "daemon.json";
export const V2_DAEMON_LOCK_FILE = "daemon.lock";
export const V2_DAEMON_METADATA_VERSION = 1;
export const V2_DAEMON_METADATA_MAX_BYTES = 4096;

export interface DaemonPaths {
  readonly home: string;
  readonly socketPath: string;
  readonly tokenPath: string;
  readonly metadataPath: string;
  readonly lockPath: string;
}

export interface DaemonMetadata {
  readonly version: typeof V2_DAEMON_METADATA_VERSION;
  readonly protocol: 1;
  readonly home: string;
  readonly homeIdentity: string;
  readonly socket: string;
  readonly pid: number;
  readonly instanceId: string;
  readonly startedAt: number;
}

export interface SocketPathCheck {
  readonly ok: boolean;
  readonly code?: "invalid_request";
  readonly message?: string;
}

export function daemonPaths(home: string | V2HomeIdentity): DaemonPaths {
  const base = typeof home === "string" ? home : home.realPath;
  return {
    home: base,
    socketPath: join(base, V2_DAEMON_SOCKET_FILE),
    tokenPath: join(base, V2_DAEMON_TOKEN_FILE),
    metadataPath: join(base, V2_DAEMON_METADATA_FILE),
    lockPath: join(base, V2_DAEMON_LOCK_FILE),
  };
}

export function maxDaemonSocketPathBytes(platform: NodeJS.Platform = process.platform): number {
  return platform === "darwin" ? 103 : 107;
}

export function validateDaemonSocketPath(
  socketPath: string,
  platform: NodeJS.Platform = process.platform,
): SocketPathCheck {
  const length = Buffer.byteLength(socketPath, "utf8");
  const limit = maxDaemonSocketPathBytes(platform);
  if (length > limit) {
    return {
      ok: false,
      code: "invalid_request",
      message: `socket path is ${String(length)} bytes; the platform limit is ${String(limit)} bytes`,
    };
  }
  return { ok: true };
}

function socketIdentityOf(stat: Stats): string {
  return `${String(stat.dev)}:${String(stat.ino)}`;
}

/** Capture the bound socket's device/inode so cleanup never unlinks a replaced path. */
export function captureDaemonSocketIdentity(socketPath: string): string {
  return socketIdentityOf(lstatSync(socketPath));
}

export function removeDaemonSocketIfOwned(paths: DaemonPaths, identity: string): boolean {
  try {
    const info = lstatSync(paths.socketPath);
    if (!info.isSocket() || info.isSymbolicLink()) return false;
    if (socketIdentityOf(info) !== identity) return false;
    rmSync(paths.socketPath, { force: true });
    return true;
  } catch {
    return false;
  }
}

export function daemonMetadataBody(metadata: DaemonMetadata): string {
  return `${JSON.stringify(metadata, null, 2)}\n`;
}

export function writeDaemonMetadataAtomic(paths: DaemonPaths, metadata: DaemonMetadata): void {
  const body = daemonMetadataBody(metadata);
  if (Buffer.byteLength(body, "utf8") > V2_DAEMON_METADATA_MAX_BYTES) {
    throw new ArgosV2Error("invalid_request", "daemon endpoint metadata exceeds its bound");
  }
  const temporary = `${paths.metadataPath}.argos-tmp-${String(process.pid)}-${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(temporary, body, { mode: 0o600, flag: "wx" });
    chmodSync(temporary, 0o600);
    renameSync(temporary, paths.metadataPath);
    chmodSync(paths.metadataPath, 0o600);
  } catch (error) {
    try {
      rmSync(temporary, { force: true });
    } catch {
      // Nothing was staged.
    }
    throw new ArgosV2Error("internal_error", "daemon endpoint metadata could not be written", {
      cause: error,
    });
  }
}

export function readDaemonMetadata(paths: DaemonPaths): DaemonMetadata | undefined {
  let info: Stats;
  try {
    info = lstatSync(paths.metadataPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new ArgosV2Error("home_invalid", "daemon endpoint metadata is not accessible");
  }
  if (info.isSymbolicLink() || !info.isFile() || info.size > V2_DAEMON_METADATA_MAX_BYTES) {
    throw new ArgosV2Error("invalid_request", "daemon endpoint metadata is not a bounded regular file");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(paths.metadataPath, "utf8")) as unknown;
  } catch {
    throw new ArgosV2Error("invalid_request", "daemon endpoint metadata is malformed");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ArgosV2Error("invalid_request", "daemon endpoint metadata is malformed");
  }
  const record = parsed as Record<string, unknown>;
  if (
    record["version"] !== V2_DAEMON_METADATA_VERSION ||
    record["protocol"] !== 1 ||
    typeof record["home"] !== "string" ||
    typeof record["homeIdentity"] !== "string" ||
    typeof record["socket"] !== "string" ||
    typeof record["pid"] !== "number" ||
    typeof record["instanceId"] !== "string" ||
    typeof record["startedAt"] !== "number"
  ) {
    throw new ArgosV2Error("invalid_request", "daemon endpoint metadata is malformed");
  }
  return parsed as DaemonMetadata;
}

/** Remove metadata only when it still names this exact owner process/instance. */
export function removeDaemonMetadataIfOwned(
  paths: DaemonPaths,
  owner: { readonly pid: number; readonly instanceId: string },
): boolean {
  let parsed: unknown;
  try {
    const info = lstatSync(paths.metadataPath);
    if (!info.isFile() || info.isSymbolicLink() || info.size > V2_DAEMON_METADATA_MAX_BYTES) {
      return false;
    }
    parsed = JSON.parse(readFileSync(paths.metadataPath, "utf8")) as unknown;
  } catch {
    return false;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
  const record = parsed as Record<string, unknown>;
  if (record["pid"] !== owner.pid || record["instanceId"] !== owner.instanceId) return false;
  try {
    rmSync(paths.metadataPath, { force: true });
    return true;
  } catch {
    return false;
  }
}

async function liveUnixSocket(socketPath: string, connectTimeoutMs = 250): Promise<boolean> {
  return await new Promise<boolean>((resolveLive) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (live: boolean): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      socket.destroy();
      resolveLive(live);
    };
    const socket = createConnection({ path: socketPath });
    socket.once("connect", () => finish(true));
    socket.once("error", (error) => {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ECONNREFUSED" || code === "ENOENT") return finish(false);
      // Any other failure means an endpoint exists but cannot be safely classified as absent.
      finish(true);
    });
    timer = setTimeout(() => finish(true), connectTimeoutMs);
  });
}

export type EndpointInspection =
  | { readonly kind: "replaceable"; readonly removeSocket: boolean; readonly removeMetadata: boolean }
  | { readonly kind: "refused"; readonly error: ArgosV2Error };

/**
 * Inspect an existing endpoint under the home lock before SQLite or any endpoint replacement:
 * a live listener or a malformed/symlinked path is refused and left untouched; a dead Unix socket
 * and regular stale metadata are replaceable. Nothing is unlinked here.
 */
export async function inspectDaemonEndpoint(paths: DaemonPaths): Promise<EndpointInspection> {
  let removeSocket = false;
  let removeMetadata = false;
  let socketStat: Stats | undefined;
  try {
    socketStat = lstatSync(paths.socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return {
        kind: "refused",
        error: new ArgosV2Error("invalid_request", "the daemon endpoint path is not accessible"),
      };
    }
  }
  if (socketStat !== undefined) {
    if (socketStat.isSymbolicLink() || !socketStat.isSocket()) {
      return {
        kind: "refused",
        error: new ArgosV2Error("invalid_request", "the daemon endpoint exists but is not a Unix socket"),
      };
    }
    if (await liveUnixSocket(paths.socketPath)) {
      return {
        kind: "refused",
        error: new ArgosV2Error(
          "daemon_unavailable",
          "the daemon endpoint is already served by another process; refusing to replace it",
        ),
      };
    }
    removeSocket = true;
  }
  let metadataStat: Stats | undefined;
  try {
    metadataStat = lstatSync(paths.metadataPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return {
        kind: "refused",
        error: new ArgosV2Error("invalid_request", "the daemon endpoint metadata is not accessible"),
      };
    }
  }
  if (metadataStat !== undefined) {
    if (metadataStat.isSymbolicLink() || !metadataStat.isFile() || metadataStat.size > V2_DAEMON_METADATA_MAX_BYTES) {
      return {
        kind: "refused",
        error: new ArgosV2Error("invalid_request", "the daemon endpoint metadata is not a bounded regular file"),
      };
    }
    removeMetadata = true;
  }
  return { kind: "replaceable", removeSocket, removeMetadata };
}

/** Remove only the inspected stale endpoint entries (never a live socket or foreign path). */
export function removeInspectedStaleEndpoint(
  paths: DaemonPaths,
  inspection: Extract<EndpointInspection, { readonly kind: "replaceable" }>,
): void {
  if (inspection.removeMetadata && existsSync(paths.metadataPath)) {
    rmSync(paths.metadataPath, { force: true });
  }
  if (inspection.removeSocket && existsSync(paths.socketPath)) {
    const info = lstatSync(paths.socketPath);
    if (info.isSocket() && !info.isSymbolicLink()) rmSync(paths.socketPath, { force: true });
  }
}

/** True when the path exists as a regular file inside the private home; diagnostic helper. */
export function daemonPathExists(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}
