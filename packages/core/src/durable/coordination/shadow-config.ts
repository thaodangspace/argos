/**
 * Operator-owned coordination configuration for Phase 3 (`off | shadow`, spec 03 FR1/FR6).
 *
 * The operator home is `$ARGOS_HOME/coordination/`:
 * - `allowlist.json` names the allowed policy id + namespace + repo + canonical sha256 hash and the
 *   relative policy file;
 * - the policy files are normalized through `parsePolicy` (strict keys, fixed cwd, no templates);
 * - the optional `discovery` block names the trusted fixture snapshot file and the schedule id whose
 *   existing fires trigger a shadow discovery.
 *
 * Nothing here writes, launches a run, or reads PR data. `off` (the default) never touches the
 * home: an installation that never opted into coordination cannot be broken by a stray file.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { parse as parseYaml } from "yaml";
import { z } from "zod";

import { ArgosError } from "../../errors.js";
import {
  NamespaceSchema,
  PolicyIdSchema,
  RepoSchema,
  Sha256Schema,
} from "../../coordination/model.js";
import { parsePolicy, policyHash, type Policy } from "../../coordination/policy.js";

// ------------------------------------------------------------------ limits and patterns

export const COORDINATION_POLICY_FILE_LIMIT = 512 * 1024;
export const COORDINATION_ALLOWLIST_FILE_LIMIT = 128 * 1024;
export const COORDINATION_POLICY_LIMIT = 8;

const SCHEDULE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

// ------------------------------------------------------------------ mode

export const COORDINATION_MODES = ["off", "shadow"] as const;
export const CoordinationModeSchema = z.enum(COORDINATION_MODES);
export type CoordinationMode = z.infer<typeof CoordinationModeSchema>;

export function normalizeCoordinationMode(value: unknown): CoordinationMode {
  const parsed = CoordinationModeSchema.safeParse(value);
  if (!parsed.success) {
    throw new ArgosError(
      "invalid_request",
      `coordination mode ${JSON.stringify(value)} is invalid: use off or shadow`,
    );
  }
  return parsed.data;
}

// ------------------------------------------------------------------ operator schemas

function safeRelativePath(value: string): boolean {
  if (value.length === 0 || value.length > 256) return false;
  if (value.includes("\0") || value.includes("\\") || isAbsolute(value)) return false;
  const parts = value.split("/");
  if (parts.length === 0) return false;
  return parts.every((part) => part.length > 0 && part !== "." && part !== "..");
}

const RelativePathSchema = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => safeRelativePath(value), {
    message: "must be a relative path inside the coordination directory",
  });

const AllowlistPolicySchema = z.strictObject({
  id: PolicyIdSchema,
  namespace: NamespaceSchema,
  repo: RepoSchema,
  policyHash: Sha256Schema,
  file: RelativePathSchema,
});

const DiscoveryConfigSchema = z.strictObject({
  scheduleId: z.string().regex(SCHEDULE_ID_PATTERN).optional(),
  snapshot: RelativePathSchema.optional(),
});

const AllowlistSchema = z.strictObject({
  policies: z.array(AllowlistPolicySchema).min(1).max(COORDINATION_POLICY_LIMIT),
  discovery: DiscoveryConfigSchema.optional(),
});

type Allowlist = z.infer<typeof AllowlistSchema>;

export interface CoordinationDiscoveryConfig {
  /** Existing schedule id whose fires trigger a shadow discovery; absent means manual only. */
  readonly scheduleId?: string;
  /** Absolute path of the trusted fixture snapshot file. */
  readonly snapshotPath: string;
}

export interface LoadedCoordinationPolicy {
  readonly id: string;
  readonly namespace: string;
  readonly repo: string;
  readonly hash: string;
  readonly policy: Policy;
  /** Relative path from the allowlist, for diagnostics only. */
  readonly file: string;
}

export interface LoadedCoordinationConfig {
  readonly mode: CoordinationMode;
  readonly dir?: string;
  readonly policies: readonly LoadedCoordinationPolicy[];
  readonly discovery?: CoordinationDiscoveryConfig;
}

export interface CoordinationConfigOptions {
  readonly mode?: CoordinationMode;
  /** Override `$ARGOS_HOME/coordination/`. */
  readonly dir?: string;
  /** Override the fixture snapshot path from the allowlist/default. */
  readonly snapshotPath?: string;
  /** Override the discovery trigger schedule id from the allowlist. */
  readonly discoveryScheduleId?: string;
}

// ------------------------------------------------------------------ reading helpers

function configError(message: string, cause?: unknown): ArgosError {
  return new ArgosError(
    "invalid_request",
    `coordination config: ${message}`,
    cause === undefined ? {} : { cause },
  );
}

function readTextFile(path: string, limit: number, what: string): string {
  const stat = statSync(path);
  if (!stat.isFile()) throw configError(`${what} is not a regular file`);
  if (stat.size > limit) throw configError(`${what} exceeds ${limit} bytes`);
  return readFileSync(path, "utf8");
}

function parseJsonObject(text: string, what: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw configError(`${what} is not valid JSON`, error);
  }
}

function parsePolicyFile(path: string, what: string): unknown {
  const extension = path.toLowerCase().split(".").at(-1) ?? "";
  const text = readTextFile(path, COORDINATION_POLICY_FILE_LIMIT, what);
  if (extension === "json") return parseJsonObject(text, what);
  if (extension === "yaml" || extension === "yml") {
    try {
      return parseYaml(text) as unknown;
    } catch (error) {
      throw configError(`${what} is not valid YAML`, error);
    }
  }
  throw configError(`${what} must be .json, .yaml, or .yml`);
}

function containedPath(dir: string, relativePath: string, what: string): string {
  const root = resolve(dir);
  const path = resolve(root, relativePath);
  const rel = relative(root, path);
  if (rel === "" || rel.startsWith(`..${sep}`) || rel === ".." || isAbsolute(rel)) {
    throw configError(`${what} escapes the coordination directory`);
  }
  return path;
}

function joinUnder(dir: string, relativePath: string, what: string): string {
  const path = containedPath(dir, relativePath, what);
  if (!existsSync(path)) throw configError(`${what} does not exist`);
  return path;
}

function parseAllowlist(path: string): Allowlist {
  if (!existsSync(path)) {
    throw configError(`missing allowlist at ${path}; create coordination/allowlist.json`);
  }
  const raw = parseJsonObject(
    readTextFile(path, COORDINATION_ALLOWLIST_FILE_LIMIT, "allowlist"),
    "allowlist",
  );
  const parsed = AllowlistSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue === undefined ? "(root)" : issue.path.join(".") || "(root)";
    throw configError(`allowlist ${where}: ${issue?.message ?? "invalid value"}`);
  }
  const seenIds = new Set<string>();
  const seenNamespaces = new Set<string>();
  for (const entry of parsed.data.policies) {
    if (seenIds.has(entry.id)) throw configError(`duplicate policy id ${JSON.stringify(entry.id)}`);
    seenIds.add(entry.id);
    const key = `${entry.namespace}/${entry.repo}`;
    if (seenNamespaces.has(key)) {
      throw configError(`duplicate policy namespace/repo ${JSON.stringify(key)}`);
    }
    seenNamespaces.add(key);
  }
  return parsed.data;
}

// ------------------------------------------------------------------ loader

/**
 * Read and validate the operator coordination configuration.
 *
 * `off` (the default) returns an empty configuration without touching the filesystem. `shadow`
 * requires a home (or an explicit `dir`), a valid allowlist, and at least one policy whose
 * normalized hash equals the allowlist's expected hash and whose id/namespace/repo match.
 */
export function loadCoordinationConfig(
  options: CoordinationConfigOptions | undefined,
  home: string | undefined,
): LoadedCoordinationConfig {
  const mode = normalizeCoordinationMode(options?.mode ?? "off");
  if (mode === "off") return { mode: "off", policies: [] };

  if (options?.dir === undefined && home === undefined) {
    throw configError("shadow mode needs a home (set ARGOS_HOME) or an explicit coordination dir");
  }
  const dir = resolve(options?.dir ?? join(home as string, "coordination"));
  const allowlist = parseAllowlist(join(dir, "allowlist.json"));

  const policies: LoadedCoordinationPolicy[] = [];
  for (const entry of allowlist.policies) {
    const policyPath = joinUnder(dir, entry.file, `policy ${JSON.stringify(entry.id)} file`);
    const raw = parsePolicyFile(policyPath, `policy ${JSON.stringify(entry.id)}`);
    let policy: Policy;
    try {
      policy = parsePolicy(raw);
    } catch (error) {
      if (error instanceof ArgosError) {
        throw configError(`policy ${JSON.stringify(entry.id)}: ${error.message}`, error);
      }
      throw error;
    }
    if (policy.id !== entry.id) {
      throw configError(
        `policy file for ${JSON.stringify(entry.id)} declares id ${JSON.stringify(policy.id)}`,
      );
    }
    if (policy.namespace !== entry.namespace) {
      throw configError(
        `policy ${JSON.stringify(entry.id)} namespace ${JSON.stringify(policy.namespace)} does not match allowlist ${JSON.stringify(entry.namespace)}`,
      );
    }
    if (policy.repo !== entry.repo) {
      throw configError(
        `policy ${JSON.stringify(entry.id)} repo ${JSON.stringify(policy.repo)} does not match allowlist ${JSON.stringify(entry.repo)}`,
      );
    }
    const hash = policyHash(policy);
    if (hash !== entry.policyHash) {
      throw configError(
        `policy ${JSON.stringify(entry.id)} hash ${hash} does not match allowlist ${entry.policyHash}`,
      );
    }
    policies.push({
      id: policy.id,
      namespace: policy.namespace,
      repo: policy.repo,
      hash,
      policy,
      file: entry.file,
    });
  }

  const allowlistDiscovery = allowlist.discovery;
  const snapshotRelative = allowlistDiscovery?.snapshot;
  const snapshotPath =
    options?.snapshotPath !== undefined
      ? resolve(options.snapshotPath)
      : snapshotRelative === undefined
        ? join(dir, "snapshot.json")
        : containedPath(dir, snapshotRelative, "discovery snapshot");
  const rawScheduleId = options?.discoveryScheduleId ?? allowlistDiscovery?.scheduleId;
  if (rawScheduleId !== undefined && !SCHEDULE_ID_PATTERN.test(rawScheduleId)) {
    throw configError(`discovery scheduleId ${JSON.stringify(rawScheduleId)} is not a valid schedule id`);
  }
  const discovery: CoordinationDiscoveryConfig = {
    ...(rawScheduleId === undefined ? {} : { scheduleId: rawScheduleId }),
    snapshotPath,
  };

  return {
    mode,
    dir,
    policies: policies.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)),
    discovery,
  };
}
