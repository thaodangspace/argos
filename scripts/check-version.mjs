#!/usr/bin/env node
/**
 * Release guard for the npm channel: a `vX.Y.Z` tag must match every workspace version, the
 * internal packages must pin each other to exactly the version being released (CLI -> core,
 * core -> SDK), and all three published packages must be installable (not `private`, not
 * `0.0.0`). The SDK is published first, then core, then the CLI.
 *
 *   node scripts/check-version.mjs v2.0.0
 *   npm run version:check -- v2.0.0
 *   node scripts/check-version.mjs --require-v2-release
 *
 * `--require-v2-release` is the release-workflow guard: the v2 distribution must not publish
 * under the old v1 version line. It fails closed unless the root version is a v2 (>= 2.0.0)
 * release version. `npm run version:check` without that flag still works on a branch.
 *
 * The tag argument falls back to `GITHUB_REF_NAME`, but only when Actions is building a tag ref
 * (`GITHUB_REF` under `refs/tags/`). A branch push or a `pull_request` event also sets
 * `GITHUB_REF_NAME` (`main`, `2/merge`), and treating those as tags failed every CI run. With no tag
 * and no workspace version mismatch, only the workspace-level checks run.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

/** Workspaces that are published to npm, in publish order, with each exact internal pin. */
const PUBLISHED = [
  { dir: "packages/sdk", dependsOn: {} },
  { dir: "packages/core", dependsOn: { "@thaodangspace/argos-sdk": null } },
  { dir: "packages/cli", dependsOn: { "@thaodangspace/argos-core": null } },
];
const ALL_WORKSPACES = PUBLISHED.map((entry) => entry.dir);

/** The single Node floor shared by the root, workspace manifests and doctor. */
const NODE_FLOOR = ">=22.19.0";
const STABLE_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const SDK_NAME = "@thaodangspace/argos-sdk";
const CORE = "@thaodangspace/argos-core";
const CLI_NAME = "@thaodangspace/argos";
const INTERNAL_PACKAGES = new Set([CORE, SDK_NAME]);

const readManifest = (dir) => JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8"));

/**
 * Actions sets `GITHUB_REF_NAME` for every ref (`v2.0.0`, `main`, `2/merge`), so only a real tag
 * ref may supply the fallback. Outside Actions neither variable is set and an explicit argument is
 * the only way to check a tag.
 */
const refTag = () => {
  const ref = process.env["GITHUB_REF"];
  if (ref !== undefined && !ref.startsWith("refs/tags/")) return undefined;
  return process.env["GITHUB_REF_NAME"] || undefined;
};

const args = process.argv.slice(2);
const unknown = args.filter(
  (argument) => argument.startsWith("--") && argument !== "--require-v2-release",
);
if (unknown.length > 0) {
  process.stderr.write(`version:check: unknown flag ${unknown.join(", ")}\n`);
  process.exit(1);
}
const requireV2 = args.includes("--require-v2-release");
const tag = args.find((argument) => !argument.startsWith("--")) ?? refTag() ?? "";
const rootManifest = readManifest(".");
const expected = rootManifest.version;
const problems = [];
if (rootManifest.engines?.node !== NODE_FLOOR) {
  problems.push(`root package.json: engines.node must be "${NODE_FLOOR}"`);
}
if (requireV2) {
  const stable = STABLE_SEMVER.exec(String(expected));
  if (stable === null) {
    problems.push(
      `version ${String(expected)} is not a stable X.Y.Z release version; an explicitly authorized v2 release version (>= 2.0.0) is required before publishing`,
    );
  } else if (Number(stable[1]) < 2) {
    problems.push(
      `version ${String(expected)} is a v1 version; an explicitly authorized v2 release version (>= 2.0.0) is required before publishing`,
    );
  }
}

for (const { dir, dependsOn } of PUBLISHED) {
  const manifest = readManifest(dir);
  const name = manifest.name ?? dir;
  if (manifest.private === true) problems.push(`${name}: still "private": true, npm would refuse it`);
  if (!manifest.version) problems.push(`${name}: no version`);
  if (manifest.version !== expected) {
    problems.push(`${name}: version ${manifest.version} does not match the root version ${expected}`);
  }
  if (manifest.version === "0.0.0") problems.push(`${name}: version 0.0.0 is not publishable`);
  if (manifest.publishConfig?.access !== "public") problems.push(`${name}: publishConfig.access must be "public"`);
  if (manifest.license !== "MIT") problems.push(`${name}: license must be "MIT"`);
  if (!manifest.engines?.node) problems.push(`${name}: no engines.node`);
  else if (manifest.engines.node !== NODE_FLOOR) {
    problems.push(`${name}: engines.node is ${manifest.engines.node}, expected ${NODE_FLOOR}`);
  }
  if (!Array.isArray(manifest.files) || !manifest.files.includes("dist")) {
    problems.push(`${name}: "files" must include dist`);
  }
  if (!manifest.repository?.url) problems.push(`${name}: no repository.url`);
  const prepublishOnly = manifest.scripts?.["prepublishOnly"];
  if (
    typeof prepublishOnly !== "string" ||
    !prepublishOnly.includes("--require-v2-release") ||
    !prepublishOnly.includes("npm run build") ||
    prepublishOnly.indexOf("--require-v2-release") > prepublishOnly.indexOf("npm run build")
  ) {
    problems.push(`${name}: prepublishOnly must run the --require-v2-release guard before npm run build`);
  }
  if (dir === "packages/core") {
    for (const asset of [
      "assets/v2/helper.mjs",
      "assets/v2/native.c",
      "assets/v2/argos-sdk.d.ts",
      "assets/v2/argos-sdk-runtime.js",
    ]) {
      if (!Array.isArray(manifest.files) || !manifest.files.includes(asset)) {
        problems.push(`${name}: "files" must include ${asset}`);
      }
    }
  }
  for (const [dependency, pin] of Object.entries(dependsOn)) {
    const declared = manifest.dependencies?.[dependency];
    if (declared === undefined) problems.push(`${name}: missing dependency ${dependency}`);
    else if (pin === null && declared !== expected) {
      problems.push(`${name}: ${dependency} is pinned to ${declared}, expected ${expected}`);
    }
  }
}

const releasePublish = rootManifest.scripts?.["release:publish"];
if (
  typeof releasePublish !== "string" ||
  !releasePublish.includes("--require-v2-release") ||
  !releasePublish.includes("npm run build") ||
  releasePublish.indexOf("--require-v2-release") > releasePublish.indexOf("npm run build") ||
  !releasePublish.includes("npm publish -w @thaodangspace/argos-sdk") ||
  !releasePublish.includes("npm publish -w @thaodangspace/argos-core") ||
  !releasePublish.includes("npm publish -w @thaodangspace/argos")
) {
  problems.push(
    'root package.json: release:publish must run the --require-v2-release guard before build and publish SDK, core and CLI',
  );
}

const sdk = readManifest("packages/sdk");
if (sdk.name !== SDK_NAME) problems.push(`${sdk.name}: package name must be ${SDK_NAME}`);
if (sdk.dependencies !== undefined && Object.keys(sdk.dependencies).length > 0) {
  problems.push(`${SDK_NAME}: SDK must not declare runtime dependencies`);
}
if (sdk.engines?.node !== NODE_FLOOR) {
  problems.push(`${SDK_NAME}: engines.node must be "${NODE_FLOOR}"`);
}
if (!Array.isArray(sdk.files) || !sdk.files.includes("dist")) {
  problems.push(`${SDK_NAME}: "files" must include dist`);
}

// Every workspace that depends on an internal package pins the exact released version. A stale pin
// in any workspace still makes `npm ci` resolve a second copy from the registry, so the whole
// repository is one lockstep graph, not just the published packages.
for (const dir of ALL_WORKSPACES) {
  const manifest = readManifest(dir);
  for (const dependency of INTERNAL_PACKAGES) {
    for (const declared of [manifest.dependencies?.[dependency], manifest.peerDependencies?.[dependency]]) {
      if (declared !== undefined && declared !== expected) {
        problems.push(`${manifest.name}: ${dependency} is pinned to ${declared}, expected ${expected}`);
      }
    }
  }
}

if (tag && tag !== `v${expected}`) {
  problems.push(`tag ${tag} does not match the workspace version v${expected}`);
}

const cli = readManifest("packages/cli");
if (cli.name !== CLI_NAME) problems.push(`${cli.name}: package name must be ${CLI_NAME}`);
if (cli.bin?.["argos"] !== "dist/index.js") problems.push(`${cli.name}: bin.argos must be dist/index.js`);

if (problems.length > 0) {
  for (const problem of problems) process.stderr.write(`version:check: ${problem}\n`);
  process.exit(1);
}

process.stdout.write(
  `version:check: ${SDK_NAME}@${expected} + ${CORE}@${expected} + ${CLI_NAME}@${expected}${tag ? ` (${tag})` : ""} ok\n`,
);
