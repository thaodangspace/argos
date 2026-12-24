#!/usr/bin/env node
/**
 * Smoke-test the three v2 tarballs before any release publishes them.
 *
 * Packs SDK, core and CLI from the built tree, inspects every tarball's file list, installs all
 * three local tarballs into one throwaway fixture (so the CLI's exact core pin and core's exact
 * SDK pin resolve without an unpublished registry version), inspects the installed dependency
 * graph, verifies the executable bin, ESM type exports and assets, typechecks the SDK example,
 * and runs the installed offline `argos validate` against it. Everything uses a private temp home
 * with no HC_SOCKET, no real endpoint, no network service and no v1 state.
 *
 * Requires a built repository: `npm run build` (or `npm test`), then `npm run test:package`.
 */

import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const SDK = "@thaodangspace/argos-sdk";
const CORE = "@thaodangspace/argos-core";
const CLI = "@thaodangspace/argos";

const PACKAGES = [
  {
    name: SDK,
    dir: "packages/sdk",
    metadata: ["package.json", "README.md", "LICENSE"],
    assets: [],
  },
  {
    name: CORE,
    dir: "packages/core",
    metadata: ["package.json", "README.md", "LICENSE"],
    assets: [
      "assets/v2/helper.mjs",
      "assets/v2/native.c",
      "assets/v2/argos-sdk.d.ts",
      "assets/v2/argos-sdk-runtime.js",
    ],
  },
  {
    name: CLI,
    dir: "packages/cli",
    metadata: ["package.json", "README.md", "LICENSE"],
    assets: [],
  },
];

const FORBIDDEN_DEPENDENCIES = [
  "@getpaseo/client",
  "@thaodangspace/argos-web",
  "argos-web",
  "croner",
  "yaml",
  "svelte",
  "tailwindcss",
];
const ALLOWED_CORE_DEPENDENCIES = new Set([
  "@earendil-works/chord",
  "@earendil-works/pi-ai",
  "@earendil-works/pi-durable",
  SDK,
  "typescript",
  "zod",
]);

const problems = [];
const check = (condition, message) => {
  if (!condition) problems.push(message);
};

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

const run = (command, args, options = {}) =>
  execFileSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    ...options,
  });

function validateExample(entrypoint, options) {
  const result = spawnSync(process.execPath, [entrypoint, "validate", "review.ts", "--json"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    // Report only the public error code, never arbitrary captured output.
    let code;
    try { code = JSON.parse(result.stdout)?.code; } catch { /* no JSON response */ }
    const reason = typeof code === "string" && /^[a-z_]{1,80}$/.test(code) ? code : "no_error_code";
    throw new Error(`installed argos validate failed (${result.signal ?? result.status}): ${reason}`);
  }
  return result.stdout;
}

function failIfProblems() {
  if (problems.length > 0) throw new Error(problems.join("\n"));
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function walkFiles(root, base = root) {
  const files = [];
  if (!existsSync(root)) return files;
  for (const entry of readdirSync(root)) {
    const full = join(root, entry);
    const info = lstatSync(full);
    if (info.isDirectory()) {
      files.push(...walkFiles(full, base));
    } else if (info.isFile()) {
      files.push(relative(base, full).split(sep).join("/"));
    }
  }
  return files.sort();
}

function expectedDistFiles(packageDir) {
  const srcRoot = join(packageDir, "src");
  const outputs = new Set(["dist/.tsbuildinfo"]);
  for (const file of walkFiles(srcRoot, srcRoot)) {
    if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
    const base = `dist/${file.slice(0, -3)}`;
    for (const suffix of [".js", ".js.map", ".d.ts", ".d.ts.map"]) outputs.add(`${base}${suffix}`);
  }
  return [...outputs].sort();
}

function expectedPackFiles(config) {
  return [
    ...config.metadata,
    ...config.assets,
    ...expectedDistFiles(join(repoRoot, config.dir)).filter((file) => !file.endsWith(".tsbuildinfo")),
  ].sort();
}

function diffSets(actual, expected) {
  const actualSet = new Set(actual);
  const expectedSet = new Set(expected);
  return {
    missing: expected.filter((file) => !actualSet.has(file)),
    extra: actual.filter((file) => !expectedSet.has(file)),
  };
}

function writeSmokePolicy(homeDir, projectRoot) {
  const policyPath = join(homeDir, "policy.json");
  writeFileSync(
    policyPath,
    `${JSON.stringify(
      {
        version: 1,
        allowedProjectRoots: [projectRoot],
        roles: { worker: { executor: "hc", target: "hc/claude" } },
        workers: { trust: "trusted", write: "read-only" },
        approvals: { mode: "voluntary" },
        limits: {
          maxOperations: 100,
          maxFanout: 12,
          maxConcurrentWorkersPerRun: 3,
          maxAttemptsPerCall: 2,
          runDeadlineMs: 86_400_000,
          maxWorkersPerHome: 6,
          maxSourceBytes: 262_144,
          maxJsonValueBytes: 65_536,
          maxFrameBytes: 1_048_576,
          maxResultBytes: 65_536,
          maxReplayBytesPerRun: 16_777_216,
          schemaDepth: 16,
          schemaNodes: 256,
          schemaBytes: 16_384,
          eventBytes: 8_192,
          queuedEvents: 500,
          pendingGates: 16,
          helperMemoryBytes: 268_435_456,
          evalCpuMs: 2_000,
          evalWallMs: 5_000,
          compileMs: 30_000,
          attemptMs: 1_800_000,
        },
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
  chmodSync(policyPath, 0o600);
}

function privateEnv(workspace) {
  const home = join(workspace, "home");
  const tmp = join(workspace, "tmp");
  const v2home = join(workspace, "v2home");
  const v1home = join(workspace, "v1-home");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(tmp, { mode: 0o700 });
  chmodSync(home, 0o700);
  chmodSync(tmp, 0o700);
  const env = {
    PATH: `${dirname(process.execPath)}:${process.env["PATH"] ?? "/usr/bin:/bin"}`,
    HOME: home,
    TMPDIR: tmp,
    LANG: "C",
    LC_ALL: "C",
    TZ: "UTC",
    ARGOS_HOME: v1home,
    ARGOS_V2_HOME: v2home,
    // Explicit private routing: the installed CLI can only probe this absent temp socket, never
    // an operator/default hc core through inherited HC_*/XDG_* or /run/user.
    HC_SOCKET: join(workspace, "hc-private", "absent.sock"),
    XDG_CONFIG_HOME: join(workspace, "hc-private", "config"),
    XDG_STATE_HOME: join(workspace, "hc-private", "state"),
    XDG_RUNTIME_DIR: join(workspace, "hc-private", "run"),
    XDG_DATA_HOME: join(workspace, "hc-private", "data"),
    XDG_CACHE_HOME: join(workspace, "hc-private", "cache"),
  };
  return { env, home, tmp, v2home, v1home };
}

function collectInstalledPackages(nodeModulesDir, found) {
  if (!existsSync(nodeModulesDir)) return;
  for (const entry of readdirSync(nodeModulesDir)) {
    if (entry.startsWith(".")) continue;
    const path = join(nodeModulesDir, entry);
    if (entry.startsWith("@")) {
      let stats;
      try {
        stats = lstatSync(path);
      } catch {
        continue;
      }
      if (!stats.isDirectory()) continue;
      for (const scoped of readdirSync(path)) {
        const packageDir = join(path, scoped);
        const manifestPath = join(packageDir, "package.json");
        if (!existsSync(manifestPath)) continue;
        const manifest = readJson(manifestPath);
        found.push(manifest);
        collectInstalledPackages(join(packageDir, "node_modules"), found);
      }
      continue;
    }
    const manifestPath = join(path, "package.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = readJson(manifestPath);
    found.push(manifest);
    collectInstalledPackages(join(path, "node_modules"), found);
  }
}

const workspace = mkdtempSync(join(tmpdir(), "argos-package-smoke-"));

try {
  // The built dist/ must exactly match the files derivable from src/ (no missing, no stale).
  const expectedDist = new Map();
  for (const config of PACKAGES) {
    const expected = expectedDistFiles(join(repoRoot, config.dir));
    expectedDist.set(config.name, expected);
    const packageDir = join(repoRoot, config.dir);
    const actual = walkFiles(join(packageDir, "dist"), packageDir);
    const { missing, extra } = diffSets(actual, expected);
    check(missing.length === 0, `${config.name} dist is missing ${missing.join(", ")}`);
    check(extra.length === 0, `${config.name} dist contains unexpected/stale files: ${extra.join(", ")}`);
  }
  failIfProblems();

  // Inject stale build products, rebuild over the stale dist/, and require the exact same file set
  // as the clean build. clean-dist removes the whole workspace dist before tsc -b.
  const staleMarkers = [];
  for (const config of PACKAGES) {
    for (const stale of ["stale-v1/retired.js", "stale-v1.js"]) {
      const marker = join(repoRoot, config.dir, "dist", ...stale.split("/"));
      mkdirSync(dirname(marker), { recursive: true });
      writeFileSync(marker, "// stale pre-Phase-18 artifact\n");
      staleMarkers.push(marker);
    }
  }
  run("npm", ["run", "build"], { cwd: repoRoot });
  for (const config of PACKAGES) {
    const expected = expectedDist.get(config.name);
    const packageDir = join(repoRoot, config.dir);
    const actual = walkFiles(join(packageDir, "dist"), packageDir);
    const { missing, extra } = diffSets(actual, expected);
    check(missing.length === 0, `${config.name} stale rebuild is missing ${missing.join(", ")}`);
    check(
      extra.length === 0,
      `${config.name} stale rebuild retained unexpected files: ${extra.join(", ")}`,
    );
  }
  for (const marker of staleMarkers) {
    check(!existsSync(marker), `stale build product survived rebuild: ${marker}`);
  }
  failIfProblems();

  const tarballDir = join(workspace, "tarballs");
  mkdirSync(tarballDir);

  // Pack all three workspaces in one call so the tarballs come from the same tree state.
  const packed = JSON.parse(
    run("npm", ["pack", "-w", SDK, "-w", CORE, "-w", CLI, "--pack-destination", tarballDir, "--json"], {
      cwd: repoRoot,
    }),
  );
  const entries = new Map(packed.map((entry) => [entry.name, entry]));
  for (const name of [SDK, CORE, CLI]) {
    check(entries.has(name), `npm pack did not produce ${name}`);
  }
  failIfProblems();

  const sdkEntry = entries.get(SDK);
  const coreEntry = entries.get(CORE);
  const cliEntry = entries.get(CLI);
  check(
    sdkEntry.version === coreEntry.version && coreEntry.version === cliEntry.version,
    `${SDK}@${sdkEntry.version}, ${CORE}@${coreEntry.version} and ${CLI}@${cliEntry.version} disagree; run \`npm run version:check\``,
  );

  for (const config of PACKAGES) {
    const entry = entries.get(config.name);
    const expected = expectedPackFiles(config);
    const actual = (entry.files ?? []).map((file) => file.path).sort();
    const { missing, extra } = diffSets(actual, expected);
    check(
      missing.length === 0,
      `${entry.name}@${entry.version} tarball is missing ${missing.join(", ")}`,
    );
    check(
      extra.length === 0,
      `${entry.name}@${entry.version} tarball packs files outside the allowlist: ${extra.join(", ")}`,
    );
  }
  failIfProblems();

  const sdkTarball = join(tarballDir, sdkEntry.filename);
  const coreTarball = join(tarballDir, coreEntry.filename);
  const cliTarball = join(tarballDir, cliEntry.filename);
  for (const tarball of [sdkTarball, coreTarball, cliTarball]) {
    check(existsSync(tarball), `expected tarball ${tarball}`);
  }
  failIfProblems();

  // Install all local tarballs into one fixture: CLI -> core and core -> SDK pins resolve locally.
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
      sdkTarball,
      coreTarball,
      cliTarball,
    ],
    { cwd: workspace },
  );

  const installedSdk = join(fixture, "node_modules", ...SDK.split("/"));
  const installedCore = join(fixture, "node_modules", ...CORE.split("/"));
  const installedCli = join(fixture, "node_modules", ...CLI.split("/"));
  const entrypoint = join(installedCli, "dist", "index.js");
  const sdkPackage = readJson(join(installedSdk, "package.json"));
  const corePackage = readJson(join(installedCore, "package.json"));
  const cliPackage = readJson(join(installedCli, "package.json"));

  check(existsSync(entrypoint), "the installed CLI has no dist/index.js");
  check(existsSync(join(installedSdk, "dist", "index.js")), "the installed SDK has no dist/index.js");
  check(existsSync(join(installedCore, "dist", "index.js")), "the installed core has no dist/index.js");
  for (const asset of [
    "assets/v2/helper.mjs",
    "assets/v2/native.c",
    "assets/v2/argos-sdk.d.ts",
    "assets/v2/argos-sdk-runtime.js",
  ]) {
    check(existsSync(join(installedCore, asset)), `the installed core is missing ${asset}`);
  }
  const pinnedCompilerVersion = corePackage.dependencies?.typescript;
  check(
    typeof pinnedCompilerVersion === "string" && /^\d+\.\d+\.\d+$/u.test(pinnedCompilerVersion),
    "the installed core does not pin an exact TypeScript version",
  );
  const compilerPackage = `@typescript/typescript-${process.platform}-${process.arch}`;
  const compilerDir = join(fixture, "node_modules", ...compilerPackage.split("/"));
  check(existsSync(join(compilerDir, "lib", "tsc")), `the installed compiler asset ${compilerPackage} is missing`);
  check(
    existsSync(join(compilerDir, "package.json")) &&
      readJson(join(compilerDir, "package.json")).version === pinnedCompilerVersion,
    `the installed compiler asset ${compilerPackage} does not match pinned ${String(pinnedCompilerVersion)}`,
  );

  for (const [packageManifest, installedDir] of [
    [sdkPackage, installedSdk],
    [corePackage, installedCore],
    [cliPackage, installedCli],
  ]) {
    check(packageManifest.version === cliEntry.version, `${packageManifest.name} installed the wrong version`);
    check(packageManifest.publishConfig?.access === "public", `${packageManifest.name} is not public`);
    check(packageManifest.license === "MIT", `${packageManifest.name} has no MIT license`);
    for (const [subpath, entry] of Object.entries(packageManifest.exports ?? {})) {
      check(
        typeof entry.types === "string" && existsSync(join(installedDir, entry.types)),
        `${packageManifest.name}${subpath} types file is missing`,
      );
      check(
        typeof entry.import === "string" && existsSync(join(installedDir, entry.import)),
        `${packageManifest.name}${subpath} import file is missing`,
      );
    }
  }
  check(
    JSON.stringify(corePackage.dependencies ?? {}) ===
      JSON.stringify({
        "@earendil-works/chord": "1.7.0",
        "@earendil-works/pi-ai": "1.7.0",
        "@earendil-works/pi-durable": "1.7.0",
        [SDK]: cliEntry.version,
        typescript: "7.0.2",
        zod: "4.6.7",
      }),
    "the installed core dependency set is not the v2 hc-only allowlist",
  );
  check(
    Object.keys(corePackage.dependencies ?? {}).every((name) => ALLOWED_CORE_DEPENDENCIES.has(name)),
    "the installed core declares a dependency outside the v2 allowlist",
  );
  check(
    JSON.stringify(cliPackage.dependencies ?? {}) === JSON.stringify({ [CORE]: cliEntry.version }),
    "the installed CLI must depend only on the exact core version",
  );
  check(
    Object.keys(sdkPackage.dependencies ?? {}).length === 0 &&
      Object.keys(sdkPackage.devDependencies ?? {}).length === 0,
    "the installed SDK must have no dependencies",
  );

  const installedPackages = [];
  collectInstalledPackages(join(fixture, "node_modules"), installedPackages);
  const installedNames = new Set(installedPackages.map((manifest) => manifest.name));
  for (const forbidden of FORBIDDEN_DEPENDENCIES) {
    check(!installedNames.has(forbidden), `the installed graph contains forbidden package ${forbidden}`);
  }
  for (const required of [SDK, CORE, CLI]) {
    check(installedNames.has(required), `the installed graph is missing ${required}`);
  }

  if (existsSync(entrypoint)) {
    check(
      (statSync(entrypoint).mode & 0o111) !== 0,
      `the installed bin is not executable (${(statSync(entrypoint).mode & 0o777).toString(8)})`,
    );
    check(readFileSync(entrypoint, "utf8").startsWith("#!"), "the installed bin has no shebang line");
  }
  check(cliPackage.bin?.["argos"] === "dist/index.js", "the installed CLI bin mapping is wrong");
  const installedBin = join(fixture, "node_modules", ".bin", "argos");
  check(existsSync(installedBin), "the installed fixture has no node_modules/.bin/argos link");
  failIfProblems();

  // The SDK example must resolve through the installed package's ESM types and typecheck.
  const reviewSource = readFileSync(join(repoRoot, "packages", "sdk", "examples", "review.ts"), "utf8");
  writeFileSync(join(fixture, "review.ts"), reviewSource, { mode: 0o600 });
  const compilerCli = join(fixture, "node_modules", "typescript", "bin", "tsc");
  check(existsSync(compilerCli), "the installed fixture has no TypeScript compiler CLI");
  if (existsSync(compilerCli)) {
    const typecheck = spawnSync(
      process.execPath,
      [
        compilerCli,
        "--noEmit",
        "--strict",
        "--target",
        "ES2023",
        "--module",
        "NodeNext",
        "--moduleResolution",
        "NodeNext",
        "--skipLibCheck",
        "review.ts",
      ],
      { cwd: fixture, encoding: "utf8" },
    );
    check(typecheck.status === 0, `typechecking the SDK example failed:\n${typecheck.stdout}${typecheck.stderr}`);
  }

  const runtimeImport = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      [
        "import { workflow, z } from '@thaodangspace/argos-sdk';",
        "const definition = workflow({ input: z.object({ goal: z.string() }), async run() { return { ok: true }; } });",
        "if (typeof definition.run !== 'function' || definition.input.descriptor.kind !== 'object') process.exit(1);",
        "const core = await import('@thaodangspace/argos-core');",
        "if (core.PACKAGE_NAME !== '@thaodangspace/argos-core') process.exit(1);",
        "for (const subpath of ['contracts', 'errors', 'evaluator', 'rpc', 'daemon']) {",
        "  await import(`@thaodangspace/argos-core/v2/${subpath}`);",
        "}",
      ].join(" "),
    ],
    { cwd: fixture, encoding: "utf8" },
  );
  check(
    runtimeImport.status === 0,
    `installed ESM imports failed:\n${runtimeImport.stdout}${runtimeImport.stderr}`,
  );

  const privatePaths = privateEnv(workspace);
  const help = run(process.execPath, [entrypoint, "--help"], {
    cwd: fixture,
    env: privatePaths.env,
  });
  check(help.includes("argos validate"), "`argos --help` did not print the v2 usage");
  check(help.includes("argos daemon start|status|stop"), "`argos --help` is missing the v2 daemon commands");
  check(!/argos serve|paseo|rex|schedule/u.test(help), "`argos --help` still advertises retired v1 commands");
  // Run the installed CLI through the npm bin shim directly (executable bit + shebang + PATH).
  const installedBinHelp = run(installedBin, ["--help"], {
    cwd: fixture,
    env: privatePaths.env,
  });
  check(installedBinHelp === help, "the installed node_modules/.bin/argos entry differs from the package entry");

  const validate = validateExample(entrypoint, {
    cwd: fixture,
    env: privatePaths.env,
  });
  const report = JSON.parse(validate);
  check(report["valid"] === true, "`argos validate` did not validate the SDK example");
  check(report["versions"]?.sdk === cliEntry.version, "`argos validate` reported the wrong pinned SDK version");
  check(
    report["versions"]?.compiler === pinnedCompilerVersion,
    "`argos validate` reported the wrong pinned compiler version",
  );
  check(!JSON.stringify(report).includes("async run"), "`argos validate` echoed source content");
  check(readdirSync(privatePaths.home).length === 0, "offline validation wrote into HOME");
  check(readdirSync(privatePaths.tmp).length === 0, "offline validation left temporary helper files");
  check(!existsSync(privatePaths.v2home), "offline validation created a v2 home");
  check(!existsSync(privatePaths.v1home), "offline validation created a v1 home");
  failIfProblems();

  // Run the installed CLI's auto-daemon path in a fresh private v2 home (no manual server start,
  // no hc endpoint, no v1 state): submit a worker-free workflow, wait for its terminal value, and
  // stop the owner gracefully.
  const runCwd = realpathSync(fixture);
  mkdirSync(privatePaths.v2home, { mode: 0o700 });
  chmodSync(privatePaths.v2home, 0o700);
  writeSmokePolicy(privatePaths.v2home, runCwd);
  writeFileSync(
    join(fixture, "empty-workflow.ts"),
    [
      "import { workflow, z } from '@thaodangspace/argos-sdk';",
      "export default workflow({",
      "  input: z.object({ goal: z.string() }),",
      "  async run(_ctx, { goal }) { return { goal }; },",
      "});",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  try {
    const submitted = run(
      process.execPath,
      [
        entrypoint,
        "run",
        "empty-workflow.ts",
        "--input-json",
        '{"goal":"installed-smoke"}',
        "--request-id",
        "package-smoke-run",
        "--json",
      ],
      { cwd: fixture, env: privatePaths.env, timeout: 60_000 },
    );
    const admitted = JSON.parse(submitted);
    check(typeof admitted["runId"] === "string" && admitted["runId"].length > 0, "installed `argos run` returned no runId");
    if (typeof admitted["runId"] === "string") {
      const waited = run(
        process.execPath,
        [entrypoint, "wait", admitted["runId"], "--timeout", "30s", "--json"],
        { cwd: fixture, env: privatePaths.env, timeout: 60_000 },
      );
      const terminal = JSON.parse(waited);
      check(terminal["status"] === "completed", "installed `argos wait` did not report completion");
      check(
        JSON.stringify(terminal["result"]) === JSON.stringify({ goal: "installed-smoke" }),
        "installed `argos wait` returned the wrong terminal value",
      );
    }
  } finally {
    spawnSync(process.execPath, [entrypoint, "daemon", "stop", "--home", privatePaths.v2home, "--json"], {
      cwd: fixture,
      env: privatePaths.env,
      encoding: "utf8",
      timeout: 30_000,
    });
  }
  check(!existsSync(privatePaths.v1home), "installed CLI touched a v1 home");
  failIfProblems();

  // Disposable synthetic 2.0.0 fixture: mutate only the throwaway installed manifests (never the
  // checkout) so installed validation and durable run identity must both derive 2.0.0 from the
  // installed core package pin instead of a hardcoded version.
  const syntheticVersion = "2.0.0";
  for (const [installedDir, manifest] of [
    [installedSdk, sdkPackage],
    [installedCore, corePackage],
    [installedCli, cliPackage],
  ]) {
    const mutated = { ...manifest, version: syntheticVersion };
    if (mutated.dependencies !== undefined) {
      mutated.dependencies = {
        ...mutated.dependencies,
        ...(mutated.dependencies[CORE] === undefined ? {} : { [CORE]: syntheticVersion }),
        ...(mutated.dependencies[SDK] === undefined ? {} : { [SDK]: syntheticVersion }),
      };
    }
    writeFileSync(join(installedDir, "package.json"), `${JSON.stringify(mutated, null, 2)}\n`);
  }
  const syntheticRoot = join(workspace, "synthetic");
  mkdirSync(syntheticRoot, { mode: 0o700 });
  const syntheticPaths = privateEnv(syntheticRoot);
  const syntheticValidate = validateExample(entrypoint, {
    cwd: fixture,
    env: syntheticPaths.env,
    timeout: 60_000,
  });
  const syntheticReport = JSON.parse(syntheticValidate);
  check(syntheticReport["valid"] === true, "synthetic 2.0.0 `argos validate` did not validate");
  check(
    syntheticReport["versions"]?.sdk === syntheticVersion,
    `synthetic 2.0.0 validation reported SDK ${String(syntheticReport["versions"]?.sdk)}`,
  );
  check(
    syntheticReport["versions"]?.compiler === pinnedCompilerVersion,
    "synthetic 2.0.0 validation reported the wrong compiler version",
  );
  check(
    syntheticReport["versions"]?.runtime === process.version,
    "synthetic 2.0.0 validation reported the wrong runtime version",
  );
  mkdirSync(syntheticPaths.v2home, { mode: 0o700 });
  chmodSync(syntheticPaths.v2home, 0o700);
  writeSmokePolicy(syntheticPaths.v2home, runCwd);
  const admitScript = join(syntheticRoot, "synthetic-admit.mjs");
  writeFileSync(
    admitScript,
    [
      'import { readFileSync } from "node:fs";',
      'import { pathToFileURL } from "node:url";',
      "const [coreRoot, home, project, sourcePath] = process.argv.slice(2);",
      'const { V2Host } = await import(pathToFileURL(`${coreRoot}/dist/v2/durable/host.js`).href);',
      'const source = readFileSync(sourcePath, "utf8");',
      "const host = await V2Host.open({",
      "  home,",
      "  authenticate: () => undefined,",
      "  clock: { now: () => 1_700_000_000_000 },",
      "});",
      "try {",
      '  const admitted = await host.admit({ requestId: "package-smoke-synthetic", source, cwd: project, input: { goal: "synthetic-2" } });',
      "  const run = await host.getRun(admitted.runId);",
      "  const artifact = await host.getArtifact(run.artifactDigest);",
      "  process.stdout.write(JSON.stringify({ status: run.status, runVersions: run.versions, artifactVersions: artifact.versions }));",
      "} finally {",
      "  await host.close();",
      "}",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  const syntheticDurable = JSON.parse(
    run(
      process.execPath,
      [admitScript, installedCore, syntheticPaths.v2home, runCwd, join(fixture, "empty-workflow.ts")],
      { cwd: fixture, env: syntheticPaths.env, timeout: 60_000 },
    ),
  );
  check(syntheticDurable["status"] === "queued", "synthetic 2.0.0 durable admission did not queue");
  check(
    syntheticDurable["runVersions"]?.sdk === syntheticVersion &&
      syntheticDurable["artifactVersions"]?.sdk === syntheticVersion,
    "synthetic 2.0.0 durable identity did not record the installed SDK pin",
  );
  check(
    JSON.stringify(syntheticDurable["runVersions"]) === JSON.stringify(syntheticReport["versions"]) &&
      JSON.stringify(syntheticDurable["artifactVersions"]) === JSON.stringify(syntheticReport["versions"]),
    "synthetic 2.0.0 installed validation and durable identity disagree",
  );
  check(!existsSync(syntheticPaths.v1home), "synthetic fixture touched a v1 home");
  failIfProblems();
} catch (error) {
  for (const problem of problems) process.stderr.write(`package-smoke: ${problem}\n`);
  const message = error instanceof Error ? error.message : String(error);
  if (!problems.some((problem) => message.includes(problem))) {
    process.stderr.write(`package-smoke: ${message}\n`);
  }
  process.exit(1);
} finally {
  rmSync(workspace, { recursive: true, force: true });
}

process.stdout.write(
  `package-smoke: ${SDK}, ${CORE} and ${CLI} pack, install, typecheck and run from local tarballs\n`,
);
