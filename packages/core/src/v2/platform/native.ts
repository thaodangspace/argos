/**
 * Shared native addon loader for the Argos v2 home lock and workload-tree RSS monitor.
 *
 * The packaged `native.c` asset is compiled once into a private temporary directory with a fixed
 * tool environment, loaded via `createRequire`, and unlinked immediately after load. A single
 * in-process cache backs both the home lock primitives and the monitor preflight; transient
 * cleanup failures retain the directory path for the registered exit retry. All failures fail
 * closed with stable `resource_monitor_unavailable`/`lock_unavailable` errors.
 */

import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { ArgosV2Error } from "../errors.js";
import {
  spawnSyncCommand,
  type NativeAddonApi,
  type NativeLockApi,
  type NativeMonitorApi,
} from "./helper.js";

export function isExecutableFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function requireRegularAsset(
  path: string,
  code: "isolation_unavailable" | "resource_monitor_unavailable",
  label: string,
): void {
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size <= 0) {
      throw new ArgosV2Error(code, `${label} asset is unavailable`);
    }
  } catch (error) {
    if (error instanceof ArgosV2Error) throw error;
    throw new ArgosV2Error(code, `${label} asset is unavailable`);
  }
}

export const TOOL_ENV = (): Record<string, string> => ({
  PATH: process.env["PATH"] ?? "/usr/bin:/bin",
  LANG: "C",
  LC_ALL: "C",
  TZ: "UTC",
});

const platformDir = dirname(fileURLToPath(import.meta.url));
const assetsDir = resolve(platformDir, "../../../assets/v2");
const nativeAssetPath = join(assetsDir, "native.c");

/** Packaged native resource-monitor C source asset path (also used by negative tests). */
export const NATIVE_MONITOR_ASSET_PATH = nativeAssetPath;

function findNodeIncludeDir(): string | null {
  const candidates: string[] = [];
  const nodedir = (process.config.variables as Record<string, unknown>)["nodedir"];
  if (typeof nodedir === "string" && nodedir.length > 0) {
    candidates.push(join(nodedir, "include", "node"));
  }
  candidates.push(
    resolve(dirname(process.execPath), "..", "include", "node"),
    join(dirname(process.execPath), "include", "node"),
    "/usr/local/include/node",
    "/opt/homebrew/include/node",
    "/usr/include/node",
  );
  for (const candidate of candidates) {
    if (existsSync(join(candidate, "node_api.h"))) return candidate;
  }
  return null;
}

function findNativeCompilerDriver(): string | null {
  for (const candidate of ["/usr/bin/cc", "/usr/bin/clang", "/usr/bin/gcc"]) {
    if (isExecutableFile(candidate)) return candidate;
  }
  const pathEnv = process.env["PATH"] ?? "";
  for (const directory of pathEnv.split(":")) {
    if (directory.length === 0) continue;
    for (const name of ["cc", "clang", "gcc"]) {
      const candidate = join(directory, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

function buildNativeMonitorAddon(outputDirectory: string): string {
  requireRegularAsset(nativeAssetPath, "resource_monitor_unavailable", "native resource monitor source");
  const includeDir = findNodeIncludeDir();
  if (includeDir === null) {
    throw new ArgosV2Error("resource_monitor_unavailable", "Node-API headers are unavailable for the native resource monitor");
  }
  const driver = findNativeCompilerDriver();
  if (driver === null) {
    throw new ArgosV2Error("resource_monitor_unavailable", "a C compiler is unavailable for the native resource monitor");
  }
  mkdirSync(outputDirectory, { recursive: true, mode: 0o700 });
  const output = join(outputDirectory, "argos_v2_monitor.node");
  const args = [
    ...(process.platform === "darwin" ? ["-dynamiclib", "-undefined", "dynamic_lookup"] : ["-shared"]),
    "-O2",
    "-fPIC",
    "-I",
    includeDir,
    "-o",
    output,
    nativeAssetPath,
  ];
  const compiled = spawnSyncCommand({
    command: driver,
    args,
    env: TOOL_ENV(),
    timeoutMs: 20_000,
    maxBuffer: 1024 * 1024,
  });
  if (compiled.errorCode !== undefined || compiled.status !== 0 || !existsSync(output)) {
    try {
      rmSync(output, { force: true });
    } catch {
      // Nothing was emitted.
    }
    throw new ArgosV2Error("resource_monitor_unavailable", "could not build the native resource monitor");
  }
  try {
    const info = lstatSync(output);
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new ArgosV2Error("resource_monitor_unavailable", "native resource monitor output is not a regular file");
    }
  } catch (error) {
    rmSync(output, { force: true });
    if (error instanceof ArgosV2Error) throw error;
    throw new ArgosV2Error("resource_monitor_unavailable", "native resource monitor output is unavailable");
  }
  chmodSync(output, 0o600);
  return output;
}

function loadNativeMonitorAddon(path: string): NativeAddonApi {
  try {
    if (!existsSync(path) || !lstatSync(path).isFile() || lstatSync(path).isSymbolicLink()) {
      throw new ArgosV2Error("resource_monitor_unavailable", "native resource monitor file is unavailable");
    }
    const require = createRequire(import.meta.url);
    const loaded = require(path) as Partial<NativeAddonApi>;
    if (typeof loaded.sampleProcessTree !== "function") {
      throw new ArgosV2Error("resource_monitor_unavailable", "native resource monitor is missing sampleProcessTree");
    }
    return loaded as NativeAddonApi;
  } catch (error) {
    if (error instanceof ArgosV2Error) throw error;
    throw new ArgosV2Error("resource_monitor_unavailable", "native resource monitor could not be loaded");
  }
}

let cachedMonitorAddon: NativeAddonApi | undefined;
let cachedMonitorDir: string | undefined;
let monitorExitRegistered = false;

export function cleanupNativeMonitorCache(): void {
  if (cachedMonitorDir !== undefined) {
    try {
      rmSync(cachedMonitorDir, { recursive: true, force: true });
      cachedMonitorDir = undefined;
    } catch {
      // Retain the directory path so the registered exit cleanup can retry.
    }
  }
  cachedMonitorAddon = undefined;
}

function nativeMonitorAddon(): NativeAddonApi {
  if (cachedMonitorAddon !== undefined) return cachedMonitorAddon;
  const directory = mkdtempSync(join(tmpdir(), "argos-v2-native-"));
  chmodSync(directory, 0o700);
  cachedMonitorDir = directory;
  if (!monitorExitRegistered) {
    monitorExitRegistered = true;
    process.once("exit", () => cleanupNativeMonitorCache());
  }
  try {
    const built = buildNativeMonitorAddon(directory);
    const loaded = loadNativeMonitorAddon(built);
    try {
      // The addon is mapped into this process once loaded; unlink the private temp artifact so a
      // terminated process cannot leave a native file behind. A transient failure retains the
      // cached path so the registered exit cleanup retries it.
      rmSync(directory, { recursive: true, force: true });
      cachedMonitorDir = undefined;
    } catch {
      // Keep cachedMonitorDir for the exit retry.
    }
    cachedMonitorAddon = loaded;
    return loaded;
  } catch (error) {
    cleanupNativeMonitorCache();
    if (error instanceof ArgosV2Error) throw error;
    throw new ArgosV2Error("resource_monitor_unavailable", "native resource monitor preparation failed");
  }
}

export function prepareMonitoredAddon(): NativeMonitorApi {
  const addon = nativeMonitorAddon();
  let snapshot: ReturnType<NativeMonitorApi["sampleProcessTree"]>;
  try {
    snapshot = addon.sampleProcessTree(process.pid);
  } catch {
    throw new ArgosV2Error("resource_monitor_unavailable", "workload-tree RSS accounting preflight failed");
  }
  if (!snapshot.ok) {
    throw new ArgosV2Error("resource_monitor_unavailable", "workload-tree RSS accounting is unavailable before launch");
  }
  if (
    !Number.isFinite(snapshot.rssBytes) ||
    !Number.isFinite(snapshot.cpuMs) ||
    !Number.isInteger(snapshot.processCount) ||
    snapshot.rssBytes < 0 ||
    snapshot.cpuMs < 0 ||
    snapshot.processCount <= 0
  ) {
    throw new ArgosV2Error("resource_monitor_unavailable", "workload-tree RSS accounting preflight returned a malformed snapshot");
  }
  return addon;
}

/**
 * Expose the already-packaged native addon builder/loader (one build path) to the v2 home lock.
 * The addon is cached in-process and unlinked after loading; a missing lock export fails closed.
 */
export function loadV2NativeAddon(): NativeAddonApi {
  const addon = nativeMonitorAddon();
  for (const key of ["lockFcntl", "unlockFcntl", "lockFlock", "unlockFlock"] as const) {
    if (typeof (addon as Partial<NativeLockApi>)[key] !== "function") {
      throw new ArgosV2Error("lock_unavailable", "native addon is missing the home lock primitives");
    }
  }
  return addon;
}
