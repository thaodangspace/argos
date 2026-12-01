#!/usr/bin/env node
/**
 * Smoke-test the tarballs npm is about to publish, before the release workflow publishes them.
 *
 * `packages/cli/test/publish.test.ts` asserts manifest metadata and the packed file list. This
 * script goes one step further and *runs* the package: it packs both workspaces, installs the
 * tarballs into a throwaway fixture, and executes the installed CLI. That catches the failure class
 * the metadata assertions cannot — a tarball that packs but does not work: a `ui/` the staging step
 * never copied, a bin without its exec bit, a core the resolver cannot satisfy. Today that class of
 * failure is only discovered *after* `@thaodangspace/argos-core` is already live on npm, which is
 * the half-published release the workflow exists to avoid.
 *
 * The CLI pins `@thaodangspace/argos-core` to the exact version it ships with, which is not on the
 * registry yet on the run that publishes it. Passing both tarballs to one `npm install` works
 * because npm satisfies the pin from the local tarball instead of the registry (verified against a
 * version absent from npm), so this needs no registry state, no token, and no network beyond the
 * public dependencies.
 *
 * Requires a built repository: `npm run build`, then `npm run build:ui` followed by the
 * `copy-ui.mjs` staging that `prepublishOnly` performs. Run it as `npm run test:package`.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const CORE = "@thaodangspace/argos-core";
const CLI = "@thaodangspace/argos";

/** Every path this file needs from the tarball, and the shapes a published tarball must not carry. */
const REQUIRED_IN_CLI = [
  "package.json",
  "README.md",
  "LICENSE",
  "dist/index.js",
  "ui/index.html",
  "ui/build.json",
  "templates/packs/claude/pack.json",
  "templates/packs/smoke/pack.json",
];
const REQUIRED_IN_CORE = ["package.json", "README.md", "LICENSE", "dist/index.js"];
const FORBIDDEN = [
  /(?:^|\/)node_modules(?:\/|$)/,
  /(?:^|\/)src(?:\/|$)/,
  /(?:^|\/)test(?:\/|$)/,
  /(?:^|\/)\.github(?:\/|$)/,
  /\.tsbuildinfo$/,
];

const problems = [];
const check = (condition, message) => {
  if (!condition) problems.push(message);
};

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/** npm exits non-zero on a failed command, so a broken pack or install fails the script loudly. */
const run = (command, args, options = {}) =>
  execFileSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    ...options,
  });

const workspace = mkdtempSync(join(tmpdir(), "argos-package-smoke-"));

try {
  const tarballDir = join(workspace, "tarballs");
  mkdirSync(tarballDir);

  // Pack both workspaces in one call so the two tarballs come from the same tree state.
  const packed = JSON.parse(
    run("npm", ["pack", "-w", CORE, "-w", CLI, "--pack-destination", tarballDir, "--json"], {
      cwd: repoRoot,
    }),
  );
  const entries = new Map(packed.map((entry) => [entry.name, entry]));
  for (const name of [CORE, CLI]) {
    check(entries.has(name), `npm pack did not produce ${name}`);
  }
  if (problems.length > 0) throw new Error(problems.join("\n"));

  const coreEntry = entries.get(CORE);
  const cliEntry = entries.get(CLI);
  check(
    coreEntry.version === cliEntry.version,
    `${CORE}@${coreEntry.version} and ${CLI}@${cliEntry.version} disagree; run \`npm run version:check\``,
  );

  const filesOf = (entry) => new Set((entry.files ?? []).map((file) => file.path));
  for (const [entry, required] of [
    [cliEntry, REQUIRED_IN_CLI],
    [coreEntry, REQUIRED_IN_CORE],
  ]) {
    const files = filesOf(entry);
    for (const path of required) {
      check(files.has(path), `${entry.name}@${entry.version} is missing ${path} in the tarball`);
    }
    for (const path of files) {
      for (const pattern of FORBIDDEN) {
        if (pattern.test(path)) {
          problems.push(`${entry.name}@${entry.version} packs ${path}, which must not be published`);
        }
      }
    }
  }

  const coreTarball = join(tarballDir, coreEntry.filename);
  const cliTarball = join(tarballDir, cliEntry.filename);
  for (const tarball of [coreTarball, cliTarball]) {
    check(existsSync(tarball), `expected tarball ${tarball}`);
  }
  if (problems.length > 0) throw new Error(problems.join("\n"));

  // --ignore-scripts: the smoke test runs the CLI, it does not need dependency lifecycle scripts.
  const fixture = join(workspace, "fixture");
  run(
    "npm",
    [
      "install",
      "--no-audit",
      "--no-fund",
      "--package-lock=false",
      "--ignore-scripts",
      "--loglevel=error",
      "--prefix",
      fixture,
      coreTarball,
      cliTarball,
    ],
    { cwd: workspace },
  );

  const installedCli = join(fixture, "node_modules", CLI);
  const installedCore = join(fixture, "node_modules", CORE);
  const entrypoint = join(installedCli, "dist", "index.js");

  check(existsSync(entrypoint), `the installed CLI has no dist/index.js`);
  check(existsSync(join(installedCli, "ui", "index.html")), `the installed CLI has no ui/index.html`);
  check(existsSync(join(installedCore, "dist", "index.js")), `the installed core has no dist/index.js`);

  if (existsSync(entrypoint)) {
    // `bin: {"argos": "dist/index.js"}` only works when the mode bit survived the tarball; `postbuild`
    // sets it and npm packs the mode, so a published CLI would be unrunnable without it.
    check(
      (statSync(entrypoint).mode & 0o111) !== 0,
      `the installed bin is not executable (${(statSync(entrypoint).mode & 0o777).toString(8)})`,
    );
    check(
      readFileSync(entrypoint, "utf8").startsWith("#!"),
      "the installed bin has no shebang line",
    );
  }

  // The resolver must have satisfied the CLI's exact core pin from the local tarball, not silently
  // installed a second copy that disagrees with the CLI.
  const installedCoreVersion = JSON.parse(
    readFileSync(join(installedCore, "package.json"), "utf8"),
  ).version;
  check(
    installedCoreVersion === coreEntry.version,
    `the installed core is ${installedCoreVersion}, expected ${coreEntry.version}`,
  );

  if (problems.length > 0) throw new Error(problems.join("\n"));

  // The UI is served by the CLI beside it; a build.json version mismatch means `ui/` was not
  // re-staged after the bump.
  const shippedVersion = JSON.parse(existsSync(join(installedCli, "ui", "build.json"))
    ? readFileSync(join(installedCli, "ui", "build.json"), "utf8")
    : "{}").version;
  check(
    shippedVersion === cliEntry.version,
    `ui/build.json says ${shippedVersion} but the CLI is ${cliEntry.version}; ` +
      "re-stage it with `npm run build:ui && node packages/cli/scripts/copy-ui.mjs`",
  );

  const help = run(process.execPath, [entrypoint, "--help"]);
  check(help.includes("argos"), "`argos --help` did not print a usage line");

  // A real invocation: `chart` loads a playbook through the installed core and touches no server,
  // no SQLite, and no socket — the two things a published CLI must never do by accident.
  const repo = join(workspace, "repo");
  mkdirSync(join(repo, ".argos", "playbooks"), { recursive: true });
  writeFileSync(
    join(repo, ".argos", "playbooks", "smoke.yaml"),
    "title: Smoke\nsteps:\n  - id: hello\n    prompt: Say hello\n",
  );
  const chart = run(process.execPath, [entrypoint, "chart", "--format", "json"], { cwd: repo });
  const graph = JSON.parse(chart);
  check(
    Array.isArray(graph.playbooks) && graph.playbooks.length === 1,
    "`argos chart` did not project the fixture playbook through the installed core",
  );

  if (problems.length > 0) throw new Error(problems.join("\n"));
} catch (error) {
  for (const problem of problems) process.stderr.write(`package-smoke: ${problem}\n`);
  const message = error instanceof Error ? error.message : String(error);
  // The collected problems are already printed; only report a message they do not already carry.
  if (!problems.some((problem) => message.includes(problem))) {
    process.stderr.write(`package-smoke: ${message}\n`);
  }
  process.exit(1);
} finally {
  rmSync(workspace, { recursive: true, force: true });
}

process.stdout.write(`package-smoke: ${CLI} and ${CORE} install and run from their tarballs\n`);
