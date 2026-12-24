#!/usr/bin/env node
/**
 * Resolve the npm release state for the v2 distribution (SDK -> core -> CLI) without publishing.
 *
 * The registry probe is fail-closed: only an explicit registry not-found (npm's E404/ETARGET
 * not-found response) counts as "absent". Authentication failures, transport errors, timeouts,
 * unexpected exit statuses and malformed replies abort resolution instead of being mistaken for a
 * missing package. The same rule applies to the GitHub release lookup.
 *
 * The workflow runs `node scripts/check-version.mjs --require-v2-release` before this script, so
 * nothing is probed or published under the old v1 version line.
 */

import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const SDK = "@thaodangspace/argos-sdk";
export const CORE = "@thaodangspace/argos-core";
export const CLI = "@thaodangspace/argos";

export class ReleaseResolveError extends Error {
  constructor(message) {
    super(message);
    this.name = "ReleaseResolveError";
  }
}

const NPM_NOT_FOUND_CODE = /npm\s+(?:error|ERR!)\s+code\s+(E404|ETARGET)\b/i;
const NPM_NOT_FOUND_TEXT =
  /(?:404\s+Not\s+Found|is\s+not\s+in\s+this\s+registry|No\s+match\s+found\s+for\s+version|No\s+matching\s+version\s+found\s+for)/i;
const NPM_ERROR_CODE = /npm\s+(?:error|ERR!)\s+code\s+([A-Z0-9_]+)\b/i;
const GH_NOT_FOUND = /(?:release\s+not\s+found|HTTP\s+404|404\s+Not\s+Found)/i;

function npmCommand() {
  return process.platform === "win32" ? "npm.cmd" : "npm";
}

function ghCommand() {
  return process.platform === "win32" ? "gh.exe" : "gh";
}

export function npmViewArgs(name, version) {
  return ["view", `${name}@${version}`, "version", "--prefer-online", "--json"];
}

export function runNpmView(args, options = {}) {
  const result = spawnSync(npmCommand(), args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 1024 * 1024,
  });
  return {
    status: result.status ?? null,
    signal: result.signal ?? null,
    error: result.error ?? null,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

export function runGhRelease(args, options = {}) {
  const result = spawnSync(ghCommand(), args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 1024 * 1024,
  });
  return {
    status: result.status ?? null,
    signal: result.signal ?? null,
    error: result.error ?? null,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function failureDetail(result) {
  const combined = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  const code = NPM_ERROR_CODE.exec(combined)?.[1];
  if (code !== undefined) return ` (${code})`;
  if (result.signal !== null && result.signal !== undefined) return ` (signal ${result.signal})`;
  return "";
}

export function classifyNpmViewResult(result, { name, version }) {
  if (result.error !== null && result.error !== undefined) {
    const message = result.error instanceof Error ? result.error.message : String(result.error);
    throw new ReleaseResolveError(`npm view ${name}@${version} could not start: ${message}`);
  }
  if (result.signal !== null && result.signal !== undefined) {
    throw new ReleaseResolveError(`npm view ${name}@${version} was terminated by ${result.signal}`);
  }
  if (result.status === 0) {
    let parsed;
    try {
      parsed = JSON.parse((result.stdout ?? "").trim());
    } catch {
      throw new ReleaseResolveError(`npm view ${name}@${version} returned malformed JSON`);
    }
    if (parsed !== version) {
      throw new ReleaseResolveError(
        `npm view ${name}@${version} returned an unexpected version instead of ${version}`,
      );
    }
    return "present";
  }
  const combined = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  const notFoundCode = NPM_NOT_FOUND_CODE.exec(combined)?.[1];
  if (notFoundCode !== undefined && NPM_NOT_FOUND_TEXT.test(combined)) return "absent";
  throw new ReleaseResolveError(
    `npm registry lookup for ${name}@${version} failed${failureDetail(result)}; only an explicit registry not-found is treated as absent`,
  );
}

export function probePackagePublished(name, version, options = {}) {
  const runNpm = options.runNpm ?? ((args) => runNpmView(args));
  const result = runNpm(npmViewArgs(name, version));
  return classifyNpmViewResult(result, { name, version }) === "present";
}

export const VERIFY_PUBLISHED_ATTEMPTS = 40;
export const VERIFY_PUBLISHED_INTERVAL_MS = 15_000;

function defaultSleep(ms) {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Wait for one just-published package to become readable from npm. A registry read can lag
 * behind a publish, so a not-yet-readable version (or a transient registry error) is retried a
 * bounded number of times with --prefer-online; only readable with the exact version succeeds.
 */
export function waitForPublishedVersion(name, version, options = {}) {
  const attempts = options.attempts ?? VERIFY_PUBLISHED_ATTEMPTS;
  const intervalMs = options.intervalMs ?? VERIFY_PUBLISHED_INTERVAL_MS;
  const probe = options.probe ?? ((probeName, probeVersion) => probePackagePublished(probeName, probeVersion, options));
  const sleep = options.sleep ?? defaultSleep;
  if (!Number.isInteger(attempts) || attempts <= 0) {
    throw new ReleaseResolveError("verify-published attempts must be a positive integer");
  }
  if (!Number.isFinite(intervalMs) || intervalMs < 0) {
    throw new ReleaseResolveError("verify-published interval must be a non-negative number");
  }
  let lastDetail = "version not readable yet";
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      if (probe(name, version)) return { verified: true, attempts: attempt };
      lastDetail = "version not readable yet";
    } catch (error) {
      lastDetail = error instanceof Error ? error.message : String(error);
    }
    if (attempt < attempts) sleep(intervalMs);
  }
  throw new ReleaseResolveError(
    `${name}@${version} is not readable from npm after ${String(attempts)} attempt(s); last check: ${lastDetail}`,
  );
}

export function probeReleaseMissing(tag, options = {}) {
  const runGh = options.runGh ?? ((args) => runGhRelease(args));
  const result = runGh(["release", "view", tag]);
  if (result.error !== null && result.error !== undefined) {
    const message = result.error instanceof Error ? result.error.message : String(result.error);
    throw new ReleaseResolveError(`gh release view ${tag} could not start: ${message}`);
  }
  if (result.signal !== null && result.signal !== undefined) {
    throw new ReleaseResolveError(`gh release view ${tag} was terminated by ${result.signal}`);
  }
  if (result.status === 0) return false;
  const combined = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (GH_NOT_FOUND.test(combined)) return true;
  throw new ReleaseResolveError(
    `GitHub release lookup for ${tag} failed (exit ${String(result.status)}); only an explicit not-found is treated as missing`,
  );
}

export function resolveRelease({
  version,
  refType = "",
  refName = "",
  dryRun = false,
  probePackage,
  probeRelease,
}) {
  if (typeof version !== "string" || version.length === 0) {
    throw new ReleaseResolveError("package.json version is missing");
  }
  const tag = `v${version}`;
  if (refType === "tag" && refName !== tag) {
    throw new ReleaseResolveError(
      `tag ${refName} does not match package.json version ${version} (expected ${tag})`,
    );
  }
  if (typeof probePackage !== "function" || typeof probeRelease !== "function") {
    throw new ReleaseResolveError("release resolution requires package and release probes");
  }

  const sdkPublished = probePackage(SDK, version);
  const corePublished = probePackage(CORE, version);
  const cliPublished = probePackage(CLI, version);
  const releaseMissing = probeRelease(tag);

  const publishSdk = dryRun ? true : !sdkPublished;
  const publishCore = dryRun ? true : !corePublished;
  const publishCli = dryRun ? true : !cliPublished;
  const enabled = dryRun ? true : publishSdk || publishCore || publishCli || releaseMissing;

  return {
    version,
    tag,
    dry_run: dryRun,
    enabled,
    publish_sdk: publishSdk,
    publish_core: publishCore,
    publish_cli: publishCli,
    sdk_published: sdkPublished,
    core_published: corePublished,
    cli_published: cliPublished,
    release_missing: releaseMissing,
  };
}

function assertTagMatches(version, refType, refName) {
  const tag = `v${version}`;
  if (refType === "tag" && refName !== tag) {
    throw new ReleaseResolveError(
      `tag ${refName} does not match package.json version ${version} (expected ${tag})`,
    );
  }
}

function runGit(root, args) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (result.error !== null && result.error !== undefined) {
    const message = result.error instanceof Error ? result.error.message : String(result.error);
    throw new ReleaseResolveError(`git ${args.join(" ")} could not start: ${message}`);
  }
  if (result.signal !== null && result.signal !== undefined) {
    throw new ReleaseResolveError(`git ${args.join(" ")} was terminated by ${result.signal}`);
  }
  return result;
}

function assertContainedInMain(root, refName) {
  const subject = refName.length > 0 ? refName : "HEAD";
  const verify = runGit(root, ["rev-parse", "--verify", "--quiet", "origin/main"]);
  if (verify.status !== 0) {
    const detail = `${verify.stderr ?? ""}`.trim();
    if (verify.status === 1 && detail.length === 0) {
      throw new ReleaseResolveError(`origin/main is missing; cannot verify ${subject} is contained in main`);
    }
    throw new ReleaseResolveError(
      `git rev-parse origin/main failed (exit ${String(verify.status)}); cannot verify ${subject} is contained in main${detail.length > 0 ? `: ${detail}` : ""}`,
    );
  }
  const ancestor = runGit(root, ["merge-base", "--is-ancestor", "HEAD", "origin/main"]);
  if (ancestor.status === 0) return;
  if (ancestor.status === 1) {
    throw new ReleaseResolveError(`${subject} is not contained in origin/main; release from main`);
  }
  const detail = `${ancestor.stderr ?? ""}`.trim();
  throw new ReleaseResolveError(
    `git merge-base failed (exit ${String(ancestor.status)}); cannot verify ${subject} is contained in origin/main${detail.length > 0 ? `: ${detail}` : ""}`,
  );
}

function renderSummary(result, refType, refName) {
  return [
    `### Release ${CLI}@${result.version}`,
    "",
    "| | |",
    "|---|---|",
    `| trigger | \`${refType}\` \`${refName}\` |`,
    `| sdk on npm | \`${String(result.sdk_published)}\` |`,
    `| core on npm | \`${String(result.core_published)}\` |`,
    `| cli on npm | \`${String(result.cli_published)}\` |`,
    `| ${result.tag} release | \`${result.release_missing ? "missing" : "present"}\` |`,
    `| publish sdk | \`${String(result.publish_sdk)}\` |`,
    `| publish core | \`${String(result.publish_core)}\` |`,
    `| publish cli | \`${String(result.publish_cli)}\` |`,
    `| dry run | \`${String(result.dry_run)}\` |`,
    "",
  ].join("\n");
}

function appendOrPrint(envName, text) {
  const path = process.env[envName];
  if (path !== undefined && path.length > 0) {
    appendFileSync(path, text, "utf8");
    return;
  }
  if (envName === "GITHUB_STEP_SUMMARY") {
    // A missing summary file outside Actions is not a failure.
    return;
  }
  process.stdout.write(text);
}

function parseVerifyOptions(argv) {
  let attempts = VERIFY_PUBLISHED_ATTEMPTS;
  let intervalMs = VERIFY_PUBLISHED_INTERVAL_MS;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--verify-published") continue;
    if (arg === "--attempts" || arg === "--interval-ms") {
      const value = argv[index + 1];
      if (value === undefined || !/^\d+$/u.test(value)) {
        throw new ReleaseResolveError(`${arg} requires a non-negative integer value`);
      }
      if (arg === "--attempts") attempts = Number(value);
      else intervalMs = Number(value);
      index += 1;
      continue;
    }
    throw new ReleaseResolveError(`unknown verify-published option: ${arg}`);
  }
  return { attempts, intervalMs };
}

function mainVerifyPublished() {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  try {
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const version = manifest?.version;
    if (typeof version !== "string" || version.length === 0) {
      throw new ReleaseResolveError("package.json version is missing");
    }
    const options = parseVerifyOptions(process.argv.slice(2));
    for (const name of [SDK, CORE, CLI]) {
      const verified = waitForPublishedVersion(name, version, options);
      process.stdout.write(
        `::notice::${name}@${version} is live on npm (attempt ${String(verified.attempts)})\n`,
      );
      appendOrPrint("GITHUB_STEP_SUMMARY", `- published: \`${name}@${version}\`\n`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`release-resolve: ${message}\n`);
    process.exit(1);
  }
}

function main() {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  try {
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const version = manifest?.version;
    if (typeof version !== "string" || version.length === 0) {
      throw new ReleaseResolveError("package.json version is missing");
    }
    const refType = process.env.REF_TYPE ?? "";
    const refName = process.env.REF_NAME ?? "";
    const dryRun = (process.env.REQUESTED_DRY_RUN ?? "") === "true";

    assertTagMatches(version, refType, refName);
    assertContainedInMain(root, refName);
    const result = resolveRelease({
      version,
      refType,
      refName,
      dryRun,
      probePackage: (name, expectedVersion) => probePackagePublished(name, expectedVersion),
      probeRelease: (tag) => probeReleaseMissing(tag),
    });

    const outputText = `${Object.entries(result)
      .map(([key, value]) => `${key}=${String(value)}`)
      .join("\n")}\n`;
    appendOrPrint("GITHUB_OUTPUT", outputText);
    appendOrPrint("GITHUB_STEP_SUMMARY", renderSummary(result, refType, refName));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`release-resolve: ${message}\n`);
    process.exit(1);
  }
}

function isEntrypoint() {
  if (process.argv[1] === undefined) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
  }
}

if (isEntrypoint()) {
  if (process.argv.includes("--verify-published")) mainVerifyPublished();
  else main();
}
