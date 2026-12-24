/**
 * The v2 npm channel: SDK -> core -> CLI, all three public and lockstep, with exact internal pins,
 * precise file allowlists, no Paseo/Rex/web/YAML/template assets, and a release workflow that fails
 * closed until a separately authorized v2 release version exists. No test publishes anything.
 */

import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const SDK_NAME = "@thaodangspace/argos-sdk";
const CORE_NAME = "@thaodangspace/argos-core";
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function copyVersionFixture(version: string, extraScripts: readonly string[] = []): string {
  const fixture = makeTemp("argos-release-fixture-");
  mkdirSync(join(fixture, "scripts"), { recursive: true });
  for (const script of ["check-version.mjs", ...extraScripts]) {
    copyFileSync(join(repoRoot, "scripts", script), join(fixture, "scripts", script));
  }
  for (const directory of [".", "packages/sdk", "packages/core", "packages/cli"]) {
    const source = manifest(directory) as unknown as Record<string, unknown>;
    const copy = JSON.parse(JSON.stringify(source)) as Record<string, unknown>;
    copy["version"] = version;
    const dependencies = copy["dependencies"] as Record<string, string> | undefined;
    if (dependencies !== undefined) {
      for (const internal of [SDK_NAME, CORE_NAME]) {
        if (dependencies[internal] !== undefined) dependencies[internal] = version;
      }
    }
    const targetDir = join(fixture, directory);
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(join(targetDir, "package.json"), `${JSON.stringify(copy, null, 2)}\n`);
  }
  return fixture;
}

function installStubNpm(fixture: string): {
  readonly env: NodeJS.ProcessEnv;
  readonly calls: () => readonly string[][];
} {
  const binDir = join(fixture, "stub-bin");
  const logPath = join(fixture, "npm-calls.jsonl");
  mkdirSync(binDir, { recursive: true });
  const npmPath = join(binDir, "npm");
  writeFileSync(
    npmPath,
    `#!/bin/sh\nexec node -e 'require("node:fs").appendFileSync(process.env.STUB_NPM_LOG, JSON.stringify(process.argv.slice(1)) + "\\n")' "$@"\n`,
    { mode: 0o755 },
  );
  chmodSync(npmPath, 0o755);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${binDir}:${dirname(process.execPath)}:${process.env["PATH"] ?? ""}`,
    STUB_NPM_LOG: logPath,
    GITHUB_REF: "",
    GITHUB_REF_NAME: "",
  };
  return {
    env,
    calls: () =>
      existsSync(logPath)
        ? readFileSync(logPath, "utf8")
            .trim()
            .split("\n")
            .filter((line) => line.length > 0)
            .map((line) => JSON.parse(line) as string[])
        : [],
  };
}

function runShell(
  cwd: string,
  command: string,
  env: NodeJS.ProcessEnv,
): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
  const result = spawnSync("sh", ["-c", command], { cwd, env, encoding: "utf8" });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

type GitStub = "valid" | "missing" | "nonancestor" | "error";

function installReleaseStubs(
  fixture: string,
  states: Readonly<Record<string, "present" | "absent" | "transport">>,
  releaseMissing: boolean,
  git: GitStub = "valid",
): NodeJS.ProcessEnv {
  const binDir = join(fixture, "stub-bin");
  mkdirSync(binDir, { recursive: true });
  const version = JSON.parse(readFileSync(join(fixture, "package.json"), "utf8")).version as string;
  const npmLines = [
    "#!/bin/sh",
    "printf '%s\\n' \"npm $*\" >> \"$STUB_RELEASE_LOG\"",
    'case "$2" in',
  ];
  for (const [name, state] of Object.entries(states)) {
    const spec = `${name}@${version}`;
    if (state === "present") {
      npmLines.push(`  ${spec}) printf '%s\\n' '"${version}"'; exit 0;;`);
    } else if (state === "absent") {
      npmLines.push(
        `  ${spec}) printf '%s\\n' 'npm error code E404' "npm error 404 '${spec}' is not in this registry." >&2; exit 1;;`,
      );
    } else {
      npmLines.push(
        `  ${spec}) printf '%s\\n' 'npm error code EAI_AGAIN' 'npm error getaddrinfo EAI_AGAIN registry.npmjs.org' >&2; exit 1;;`,
      );
    }
  }
  npmLines.push("esac", "exit 1", "");
  const npmPath = join(binDir, "npm");
  writeFileSync(npmPath, npmLines.join("\n"), { mode: 0o755 });
  chmodSync(npmPath, 0o755);
  const ghPath = join(binDir, "gh");
  const ghLines = [
    "#!/bin/sh",
    "printf '%s\\n' \"gh $*\" >> \"$STUB_RELEASE_LOG\"",
    ...(releaseMissing
      ? ["printf '%s\\n' 'release not found' >&2", "exit 1"]
      : ["exit 0"]),
  ];
  writeFileSync(ghPath, `${ghLines.join("\n")}\n`, { mode: 0o755 });
  chmodSync(ghPath, 0o755);
  const gitLines = [
    "#!/bin/sh",
    "printf '%s\\n' \"git $*\" >> \"$STUB_RELEASE_LOG\"",
    'case "$1" in',
    "  rev-parse)",
    ...(git === "missing"
      ? ["    exit 1;;"]
      : git === "error"
        ? ["    printf '%s\\n' 'fatal: not a git repository' >&2", "    exit 128;;"]
        : ["    printf '%s\\n' '0123456789abcdef0123456789abcdef01234567'", "    exit 0;;"]),
    "  merge-base)",
    ...(git === "nonancestor" ? ["    exit 1;;"] : ["    exit 0;;"]),
    "esac",
    "exit 128",
    "",
  ];
  const gitPath = join(binDir, "git");
  writeFileSync(gitPath, gitLines.join("\n"), { mode: 0o755 });
  chmodSync(gitPath, 0o755);
  return {
    ...process.env,
    PATH: `${binDir}:${process.env["PATH"] ?? ""}`,
    REF_TYPE: "push",
    REF_NAME: "main",
    REQUESTED_DRY_RUN: "false",
    GITHUB_REF: "",
    GITHUB_REF_NAME: "",
    STUB_RELEASE_LOG: join(fixture, "stub-calls.log"),
  };
}

function parseGithubOutput(path: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const separator = line.indexOf("=");
    if (separator > 0) values[line.slice(0, separator)] = line.slice(separator + 1);
  }
  return values;
}

interface Manifest {
  readonly name?: string;
  readonly version?: string;
  readonly private?: boolean;
  readonly license?: string;
  readonly engines?: { readonly node?: string };
  readonly workspaces?: readonly string[];
  readonly files?: readonly string[];
  readonly publishConfig?: { readonly access?: string };
  readonly repository?: { readonly url?: string; readonly directory?: string };
  readonly scripts?: Readonly<Record<string, string>>;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly devDependencies?: Readonly<Record<string, string>>;
  readonly bin?: Readonly<Record<string, string>>;
  readonly exports?: Readonly<Record<string, { readonly types?: string; readonly import?: string }>>;
}

const manifest = (directory: string): Manifest =>
  JSON.parse(readFileSync(join(repoRoot, directory, "package.json"), "utf8")) as Manifest;

const root = manifest(".");
const sdk = manifest("packages/sdk");
const core = manifest("packages/core");
const cli = manifest("packages/cli");
const published = [sdk, core, cli];
const NODE_FLOOR = ">=22.19.0";

function packedFiles(directory: string): string[] {
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const packed = execFileSync(npm, ["pack", "--dry-run", "--json"], {
    cwd: join(repoRoot, directory),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  const entries = JSON.parse(packed) as Array<{ files?: Array<{ path: string }> }>;
  return (entries[0]?.files ?? []).map((file) => file.path);
}

describe("v2 npm package manifests", () => {
  it("retires the web workspace and keeps the three published packages lockstep", () => {
    const version = root.version;
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(version).not.toBe("0.0.0");
    expect(root.engines?.node).toBe(NODE_FLOOR);
    expect(root.workspaces).toEqual(["packages/*"]);
    expect(existsSync(join(repoRoot, "packages/web"))).toBe(false);
    for (const packageManifest of published) {
      expect(packageManifest.version, packageManifest.name).toBe(version);
    }
  });

  it("publishes SDK, core and CLI with public metadata and exact internal pins", () => {
    expect(sdk.name).toBe("@thaodangspace/argos-sdk");
    expect(core.name).toBe("@thaodangspace/argos-core");
    expect(cli.name).toBe("@thaodangspace/argos");
    expect(sdk.dependencies ?? {}).toEqual({});
    expect(sdk.devDependencies ?? {}).toEqual({});
    expect(core.dependencies).toEqual({
      "@earendil-works/chord": "1.7.0",
      "@earendil-works/pi-ai": "1.7.0",
      "@earendil-works/pi-durable": "1.7.0",
      "@thaodangspace/argos-sdk": sdk.version,
      typescript: "7.0.2",
      zod: "4.6.7",
    });
    expect(cli.dependencies).toEqual({ "@thaodangspace/argos-core": core.version });
    for (const packageManifest of published) {
      for (const version of [
        ...Object.values(packageManifest.dependencies ?? {}),
        ...Object.values(packageManifest.devDependencies ?? {}),
      ]) {
        expect(version).toMatch(/^\d+\.\d+\.\d+$/u);
      }
      expect(JSON.stringify(packageManifest)).not.toMatch(
        /@getpaseo|\bcroner\b|\byaml\b|argos-web|svelte|tailwind/u,
      );
    }
  });

  it.each(published)("gives $name publishable metadata, ESM types and a precise allowlist", (packageManifest) => {
    expect(packageManifest.private).toBeUndefined();
    expect(packageManifest.publishConfig?.access).toBe("public");
    expect(packageManifest.license).toBe("MIT");
    expect(packageManifest.engines?.node).toBe(NODE_FLOOR);
    expect(packageManifest.repository?.url).toContain("github.com/thaodangspace/argos");
    const prepublishOnly = packageManifest.scripts?.["prepublishOnly"] ?? "";
    expect(prepublishOnly).toContain("--require-v2-release");
    expect(prepublishOnly).toContain("npm run build");
    expect(prepublishOnly.indexOf("--require-v2-release")).toBeLessThan(
      prepublishOnly.indexOf("npm run build"),
    );
    expect(packageManifest.exports?.["."]?.types).toBe("./dist/index.d.ts");
    expect(packageManifest.exports?.["."]?.import).toBe("./dist/index.js");
  });

  it("declares the exact file allowlists and CLI bin", () => {
    expect(sdk.files).toEqual(["dist", "!dist/.tsbuildinfo"]);
    expect(core.files).toEqual([
      "dist",
      "assets/v2/helper.mjs",
      "assets/v2/native.c",
      "assets/v2/argos-sdk.d.ts",
      "assets/v2/argos-sdk-runtime.js",
      "!dist/.tsbuildinfo",
    ]);
    expect(cli.files).toEqual(["dist", "!dist/.tsbuildinfo"]);
    expect(cli.bin?.["argos"]).toBe("dist/index.js");
    expect(Object.keys(core.exports ?? {}).sort()).toEqual([
      ".",
      "./v2/contracts",
      "./v2/daemon",
      "./v2/errors",
      "./v2/evaluator",
      "./v2/rpc",
    ]);
  });

  it("removes obsolete UI, bench, perf and local restart npm hooks from the root", () => {
    for (const script of [
      "build:ui",
      "check:ui",
      "dev:ui",
      "logo",
      "bench",
      "bench:report",
      "test:perf",
      "local:restart",
    ]) {
      expect(root.scripts?.[script], script).toBeUndefined();
    }
    const publish = root.scripts?.["release:publish"] ?? "";
    const guardAt = publish.indexOf("--require-v2-release");
    const buildAt = publish.indexOf("npm run build");
    const sdkAt = publish.indexOf("@thaodangspace/argos-sdk");
    const coreAt = publish.indexOf("@thaodangspace/argos-core");
    const cliAt = publish.lastIndexOf("@thaodangspace/argos");
    expect(guardAt).toBeGreaterThan(-1);
    expect(buildAt).toBeGreaterThan(guardAt);
    expect(sdkAt).toBeGreaterThan(buildAt);
    expect(coreAt).toBeGreaterThan(sdkAt);
    expect(cliAt).toBeGreaterThan(coreAt);
    expect(publish).not.toContain("build:ui");
    // The user's local restart script is left untouched even though its npm hook is gone.
    expect(existsSync(join(repoRoot, "scripts/local-restart.sh"))).toBe(true);
    expect(statSync(join(repoRoot, "scripts/local-restart.sh")).isFile()).toBe(true);
    expect(root.scripts?.["test:v2:release"]).toBe(
      "npm run build && vitest run --config vitest.v2-release.config.ts",
    );
    expect(root.scripts?.["test:v2:hc"]).toBe(
      "npm run build && vitest run --config vitest.v2-real.config.ts packages/core/test/e2e/v2/hc.real.ts",
    );
  });

  it("packs only the v2 files and ships README/LICENSE with each package", () => {
    const licence = readFileSync(join(repoRoot, "LICENSE"), "utf8");
    for (const directory of ["packages/sdk", "packages/core", "packages/cli"]) {
      expect(existsSync(join(repoRoot, directory, "README.md")), directory).toBe(true);
      expect(readFileSync(join(repoRoot, directory, "LICENSE"), "utf8"), directory).toBe(licence);
    }

    const sdkFiles = packedFiles("packages/sdk");
    expect(sdkFiles).toEqual(
      expect.arrayContaining([
        "package.json",
        "README.md",
        "LICENSE",
        "dist/index.js",
        "dist/index.d.ts",
        "dist/context.js",
        "dist/schema.js",
        "dist/workflow.js",
      ]),
    );
    expect(sdkFiles.some((file) => file.endsWith(".tsbuildinfo"))).toBe(false);
    expect(sdkFiles.some((file) => file.startsWith("src/") || file.startsWith("test/"))).toBe(false);

    const coreFiles = packedFiles("packages/core");
    expect(coreFiles).toEqual(
      expect.arrayContaining([
        "package.json",
        "README.md",
        "LICENSE",
        "dist/index.js",
        "dist/v2/contracts.js",
        "dist/v2/errors.js",
        "dist/v2/evaluator/supervisor.js",
        "dist/v2/rpc/client.js",
        "dist/v2/daemon/owner.js",
        "dist/hc/client.js",
        "assets/v2/helper.mjs",
        "assets/v2/native.c",
        "assets/v2/argos-sdk.d.ts",
        "assets/v2/argos-sdk-runtime.js",
      ]),
    );
    for (const file of coreFiles) {
      expect(file, file).not.toMatch(/^(?:src|test|bench)\//u);
      expect(file, file).not.toMatch(/\.tsbuildinfo$/u);
      if (file.startsWith("dist/")) {
        expect(file, file).not.toMatch(
          /^dist\/(?:playbook|engine|durable|paseo|rex|schedule|coordination|git|rpc|view|commands|packs)\//u,
        );
        expect(file, file).not.toMatch(/^dist\/(?:history|paths|errors)\.js$/u);
      }
    }

    const cliFiles = packedFiles("packages/cli");
    expect(cliFiles).toEqual(
      expect.arrayContaining([
        "package.json",
        "README.md",
        "LICENSE",
        "dist/index.js",
        "dist/v2/index.js",
        "dist/v2/spawn.js",
      ]),
    );
    for (const file of cliFiles) {
      expect(file, file).not.toMatch(/^(?:src|test|templates|ui)\//u);
      expect(file, file).not.toMatch(/\.tsbuildinfo$/u);
      expect(file, file).not.toMatch(/^dist\/(?:commands|packs|main|args|ui-dir)\./u);
    }
  });
});

describe("v2 CI workflows", () => {
  it("removes UI build steps and requires both supported platforms, Node floor/current CI line and release checks", () => {
    for (const file of ["test.yml", "release.yml"]) {
      const workflow = readFileSync(join(repoRoot, ".github", "workflows", file), "utf8");
      expect(workflow, file).not.toContain("build:ui");
      expect(workflow, file).not.toContain("copy-ui.mjs");
      expect(workflow, file).not.toContain("argos-web");
      expect(workflow, file).toMatch(/check-version\.mjs|npm run version:check/u);
      expect(workflow, file).toContain("npm run test:package");
      expect(workflow, file).toContain("npm run test:v2:release");
      expect(workflow, file).toContain("npm run test:e2e");
      expect(workflow, file).toContain("npm audit --audit-level=high");
    }
    const testWorkflow = readFileSync(join(repoRoot, ".github", "workflows", "test.yml"), "utf8");
    expect(testWorkflow).toContain("os: [ubuntu-latest, macos-latest]");
    expect(testWorkflow).toContain('node-version: ["22.19.0", "22"]');
    expect(testWorkflow).toContain("runs-on: ${{ matrix.os }}");
    expect(testWorkflow).toContain("node-version: ${{ matrix.node-version }}");
    expect(testWorkflow).toContain("node -v");
  });

  it("fails closed on the old v1 version before probing or publishing", () => {
    const workflow = readFileSync(join(repoRoot, ".github", "workflows", "release.yml"), "utf8");
    const guard = workflow.indexOf("node scripts/check-version.mjs --require-v2-release");
    const resolve = workflow.indexOf("node scripts/release-resolve.mjs");
    const publish = workflow.indexOf("npm publish -w @thaodangspace/argos-sdk");
    expect(guard).toBeGreaterThan(-1);
    expect(resolve).toBeGreaterThan(guard);
    expect(publish).toBeGreaterThan(resolve);
    const publishJob = workflow.slice(workflow.indexOf("Publish to npm"));
    expect(publishJob).toContain("node scripts/check-version.mjs --require-v2-release");
  });

  it("publishes SDK, core and CLI in order and handles partial publication and dry runs", () => {
    const workflow = readFileSync(join(repoRoot, ".github", "workflows", "release.yml"), "utf8");
    const resolver = readFileSync(join(repoRoot, "scripts", "release-resolve.mjs"), "utf8");
    expect(workflow).toContain("branches: [main]");
    expect(workflow).toContain('tags: ["v*"]');
    expect(workflow).toContain("workflow_dispatch");
    expect(workflow).toContain("core_published: ${{ steps.release.outputs.core_published }}");
    expect(workflow).toContain("cli_published: ${{ steps.release.outputs.cli_published }}");
    expect(workflow).toContain("sdk_published: ${{ steps.release.outputs.sdk_published }}");
    expect(workflow).toContain("publish_sdk");
    expect(workflow).toContain("publish_core");
    expect(workflow).toContain("publish_cli");

    const sdkPublish = workflow.indexOf("npm publish -w @thaodangspace/argos-sdk");
    const corePublish = workflow.indexOf("npm publish -w @thaodangspace/argos-core");
    const cliPublish = workflow.indexOf("npm publish -w @thaodangspace/argos ");
    expect(sdkPublish).toBeGreaterThan(-1);
    expect(corePublish).toBeGreaterThan(sdkPublish);
    expect(cliPublish).toBeGreaterThan(corePublish);
    expect(workflow).toContain("--provenance");
    expect(workflow).toContain("environment: npm-publish");
    expect(workflow).toContain("id-token: write");
    expect(workflow).toContain("contents: write");
    expect(resolver).toContain("--prefer-online");
    expect(workflow).toContain("needs.resolve.outputs.enabled == 'true'");
    expect(workflow).toContain("export NODE_AUTH_TOKEN=\"$NPM_TOKEN\"");
    expect(workflow).toContain("dist.integrity");
    expect(workflow).toContain("gh release create");
    expect(workflow.split("ALREADY_PUBLISHED: ${{ needs.resolve.outputs").length - 1).toBe(3);
    expect(workflow.split('if [ "$ALREADY_PUBLISHED" = "true" ]; then').length - 1).toBe(3);
    expect(workflow).toContain('if [ "${#assets[@]}" -ne 3 ]');
    expect(workflow).toContain("sdk_published");
    expect(workflow).toContain("release_missing: ${{ steps.release.outputs.release_missing }}");
    expect(resolver).toContain('["release", "view", tag]');
    expect(resolver).toContain("publishSdk || publishCore || publishCli || releaseMissing");
    const verify = workflow.slice(
      workflow.indexOf("Verify the published versions"),
      workflow.indexOf("Create tag and GitHub release"),
    );
    expect(verify).toContain("node scripts/release-resolve.mjs --verify-published");
    expect(resolver).toContain("VERIFY_PUBLISHED_ATTEMPTS = 40");
    expect(resolver).toContain("VERIFY_PUBLISHED_INTERVAL_MS = 15_000");
    expect(resolver).toContain("waitForPublishedVersion");
    for (const name of [
      "@thaodangspace/argos-sdk",
      "@thaodangspace/argos-core",
      "@thaodangspace/argos",
    ]) {
      expect(workflow).toContain(name);
    }
    const release = workflow.slice(workflow.indexOf("Create tag and GitHub release"));
    expect(release).toContain("readable()");
    expect(release).toContain("@thaodangspace/argos-sdk");
  });
});

describe("scripts/check-version.mjs", () => {
  const run = (
    args: string[],
    env: Record<string, string> = {},
  ): { status: number; stdout: string; stderr: string } => {
    try {
      const stdout = execFileSync(process.execPath, [join(repoRoot, "scripts", "check-version.mjs"), ...args], {
        cwd: repoRoot,
        env: { ...process.env, GITHUB_REF: "", GITHUB_REF_NAME: "", ...env },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      return { status: 0, stdout, stderr: "" };
    } catch (error) {
      const failure = error as { status?: number; stdout?: string; stderr?: string };
      return { status: failure.status ?? 1, stdout: failure.stdout ?? "", stderr: failure.stderr ?? "" };
    }
  };

  it("accepts a tag that matches the workspace version", () => {
    const result = run([`v${root.version}`]);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`@thaodangspace/argos@${root.version}`);
    expect(result.stdout).toContain(`@thaodangspace/argos-sdk@${root.version}`);
    expect(result.stdout).toContain(`@thaodangspace/argos-core@${root.version}`);
  });

  it("refuses a tag that does not match", () => {
    const result = run(["v9.9.9"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("does not match the workspace version");
  });

  const runFixture = (
    fixture: string,
    args: string[],
    env: Record<string, string> = {},
  ): { status: number; stdout: string; stderr: string } => {
    try {
      const stdout = execFileSync(
        process.execPath,
        [join(fixture, "scripts", "check-version.mjs"), ...args],
        {
          cwd: fixture,
          env: { ...process.env, GITHUB_REF: "", GITHUB_REF_NAME: "", ...env },
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      return { status: 0, stdout, stderr: "" };
    } catch (error) {
      const failure = error as { status?: number; stdout?: string; stderr?: string };
      return { status: failure.status ?? 1, stdout: failure.stdout ?? "", stderr: failure.stderr ?? "" };
    }
  };

  it("fails closed on a disposable v1 fixture when --require-v2-release is set", () => {
    const fixture = copyVersionFixture("1.9.9");
    const result = runFixture(fixture, ["--require-v2-release"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("v1 version");
    expect(result.stderr).toContain(">= 2.0.0");
  });

  it("accepts a stable synthetic 2.0.0 fixture and rejects malformed or prerelease versions", () => {
    const authorized = copyVersionFixture("2.0.0");
    const accepted = runFixture(authorized, ["--require-v2-release", "v2.0.0"]);
    expect(accepted.stderr).toBe("");
    expect(accepted.status).toBe(0);
    expect(accepted.stdout).toContain(`@thaodangspace/argos@2.0.0`);

    for (const version of ["2.0.0-rc.1", "2.0", "2.0.0+build", "v2.0.0", "02.0.0"]) {
      const fixture = copyVersionFixture(version);
      const result = runFixture(fixture, ["--require-v2-release"]);
      expect(result.status, version).toBe(1);
      expect(result.stderr, version).toContain("stable X.Y.Z release version");
      expect(result.stderr, version).toContain(">= 2.0.0");
    }
  });

  it.each(["packages/sdk", "packages/core", "packages/cli"])(
    "guards the %s prepublishOnly hook before any build or publish",
    (workspace) => {
      const script = manifest(workspace).scripts?.["prepublishOnly"] ?? "";
      expect(script).toContain("--require-v2-release");
      expect(script.indexOf("--require-v2-release")).toBeLessThan(script.indexOf("npm run build"));

      for (const version of ["1.9.9", "2.0.0-rc.1"]) {
        const fixture = copyVersionFixture(version);
        const stub = installStubNpm(fixture);
        const result = runShell(join(fixture, workspace), script, stub.env);
        expect(result.status, version).toBe(1);
        expect(stub.calls(), version).toEqual([]);
      }

      const authorized = copyVersionFixture("2.0.0");
      const stub = installStubNpm(authorized);
      const result = runShell(join(authorized, workspace), script, stub.env);
      expect(result.status).toBe(0);
      expect(stub.calls()).toEqual([["run", "build"]]);
    },
  );

  it("guards release:publish before build and publishes SDK, core then CLI only when authorized", () => {
    const script = root.scripts?.["release:publish"] ?? "";
    expect(script).toContain("--require-v2-release");
    expect(script.indexOf("--require-v2-release")).toBeLessThan(script.indexOf("npm run build"));

    for (const version of ["1.0.0", "1.9.9", "2.0.0-rc.1"]) {
      const fixture = copyVersionFixture(version);
      const stub = installStubNpm(fixture);
      const result = runShell(fixture, script, stub.env);
      expect(result.status, version).toBe(1);
      expect(stub.calls(), version).toEqual([]);
    }

    const authorized = copyVersionFixture("2.0.0");
    const stub = installStubNpm(authorized);
    const result = runShell(authorized, script, stub.env);
    expect(result.status).toBe(0);
    expect(stub.calls()).toEqual([
      ["run", "build"],
      ["publish", "-w", "@thaodangspace/argos-sdk"],
      ["publish", "-w", "@thaodangspace/argos-core"],
      ["publish", "-w", "@thaodangspace/argos"],
    ]);
  });

  it("refuses an unknown flag", () => {
    const result = run(["--bogus"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("unknown flag");
  });

  it("accepts a branch run with no tag", () => {
    expect(run([]).status).toBe(0);
  });

  it.each([
    ["a branch push", { GITHUB_REF: "refs/heads/main", GITHUB_REF_NAME: "main" }],
    ["a pull_request merge ref", { GITHUB_REF: "refs/pull/2/merge", GITHUB_REF_NAME: "2/merge" }],
  ])("ignores GITHUB_REF_NAME on %s", (_label, env) => {
    const result = run([], env);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain("main");
  });

  it("reads the tag from GITHUB_REF_NAME on a tag ref", () => {
    const result = run([], { GITHUB_REF: `refs/tags/v${root.version}`, GITHUB_REF_NAME: `v${root.version}` });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`(v${root.version})`);
  });

  it("refuses a tag ref that does not match", () => {
    const result = run([], { GITHUB_REF: "refs/tags/v9.9.9", GITHUB_REF_NAME: "v9.9.9" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("tag v9.9.9 does not match the workspace version");
  });
});

describe("scripts/release-resolve.mjs CLI", () => {
  it("writes partial/repair outputs and fails closed through the real script", () => {
    const fixture = copyVersionFixture("2.0.0", ["release-resolve.mjs"]);
    const outputPath = join(fixture, "github-output");
    const summaryPath = join(fixture, "github-summary");
    writeFileSync(outputPath, "");
    writeFileSync(summaryPath, "");
    const env = installReleaseStubs(
      fixture,
      {
        "@thaodangspace/argos-sdk": "present",
        "@thaodangspace/argos-core": "absent",
        "@thaodangspace/argos": "present",
      },
      true,
    );
    env["GITHUB_OUTPUT"] = outputPath;
    env["GITHUB_STEP_SUMMARY"] = summaryPath;
    const result = spawnSync(process.execPath, [join(fixture, "scripts", "release-resolve.mjs")], {
      cwd: fixture,
      env,
      encoding: "utf8",
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(parseGithubOutput(outputPath)).toEqual({
      version: "2.0.0",
      tag: "v2.0.0",
      dry_run: "false",
      enabled: "true",
      publish_sdk: "false",
      publish_core: "true",
      publish_cli: "false",
      sdk_published: "true",
      core_published: "false",
      cli_published: "true",
      release_missing: "true",
    });
    expect(readFileSync(summaryPath, "utf8")).toContain("| v2.0.0 release | `missing` |");
  });

  it("exits non-zero without outputs on an auth/transport registry failure", () => {
    const fixture = copyVersionFixture("2.0.0", ["release-resolve.mjs"]);
    const outputPath = join(fixture, "github-output");
    writeFileSync(outputPath, "");
    const env = installReleaseStubs(
      fixture,
      {
        "@thaodangspace/argos-sdk": "present",
        "@thaodangspace/argos-core": "transport",
        "@thaodangspace/argos": "present",
      },
      false,
    );
    env["GITHUB_OUTPUT"] = outputPath;
    const result = spawnSync(process.execPath, [join(fixture, "scripts", "release-resolve.mjs")], {
      cwd: fixture,
      env,
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("release-resolve:");
    expect(result.stderr).toContain("EAI_AGAIN");
    expect(readFileSync(outputPath, "utf8")).toBe("");
  });
});

describe("scripts/release-resolve.mjs main containment", () => {
  const allPresent = {
    "@thaodangspace/argos-sdk": "present" as const,
    "@thaodangspace/argos-core": "present" as const,
    "@thaodangspace/argos": "present" as const,
  };

  const runContainment = (git: GitStub) => {
    const fixture = copyVersionFixture("2.0.0", ["release-resolve.mjs"]);
    const outputPath = join(fixture, "github-output");
    const summaryPath = join(fixture, "github-summary");
    writeFileSync(outputPath, "");
    writeFileSync(summaryPath, "");
    const env = installReleaseStubs(fixture, allPresent, false, git);
    env["GITHUB_OUTPUT"] = outputPath;
    env["GITHUB_STEP_SUMMARY"] = summaryPath;
    const result = spawnSync(process.execPath, [join(fixture, "scripts", "release-resolve.mjs")], {
      cwd: fixture,
      env,
      encoding: "utf8",
    });
    const logPath = join(fixture, "stub-calls.log");
    const calls = existsSync(logPath)
      ? readFileSync(logPath, "utf8")
          .split("\n")
          .filter((line) => line.length > 0)
      : [];
    return {
      result,
      outputPath,
      output: readFileSync(outputPath, "utf8"),
      summary: readFileSync(summaryPath, "utf8"),
      calls,
    };
  };

  const expectNoProbesOrOutputs = (run: ReturnType<typeof runContainment>): void => {
    expect(run.result.status).toBe(1);
    expect(run.result.stderr).toContain("release-resolve:");
    expect(run.output).toBe("");
    expect(run.summary).toBe("");
    expect(run.calls.some((line) => line.startsWith("npm "))).toBe(false);
    expect(run.calls.some((line) => line.startsWith("gh "))).toBe(false);
  };

  it("fails closed before probing or outputs when origin/main is missing", () => {
    const run = runContainment("missing");
    expectNoProbesOrOutputs(run);
    expect(run.result.stderr).toContain("origin/main is missing");
    expect(run.calls).toContain("git rev-parse --verify --quiet origin/main");
    expect(run.calls.some((line) => line.startsWith("git merge-base "))).toBe(false);
  });

  it("fails closed before probing or outputs on a git error", () => {
    const run = runContainment("error");
    expectNoProbesOrOutputs(run);
    expect(run.result.stderr).toContain("rev-parse origin/main failed");
    expect(run.result.stderr).toContain("fatal: not a git repository");
    expect(run.calls).toContain("git rev-parse --verify --quiet origin/main");
  });

  it("fails closed before probing or outputs when HEAD is not an ancestor of origin/main", () => {
    const run = runContainment("nonancestor");
    expectNoProbesOrOutputs(run);
    expect(run.result.stderr).toContain("main is not contained in origin/main; release from main");
    expect(run.calls).toContain("git rev-parse --verify --quiet origin/main");
    expect(run.calls).toContain("git merge-base --is-ancestor HEAD origin/main");
  });

  it("probes and writes outputs when HEAD is contained in origin/main", () => {
    const run = runContainment("valid");
    expect(run.result.stderr).toBe("");
    expect(run.result.status).toBe(0);
    expect(run.calls).toContain("git rev-parse --verify --quiet origin/main");
    expect(run.calls).toContain("git merge-base --is-ancestor HEAD origin/main");
    expect(run.calls.some((line) => line.startsWith("npm view "))).toBe(true);
    expect(run.calls).toContain("gh release view v2.0.0");
    expect(parseGithubOutput(run.outputPath)).toEqual({
      version: "2.0.0",
      tag: "v2.0.0",
      dry_run: "false",
      enabled: "false",
      publish_sdk: "false",
      publish_core: "false",
      publish_cli: "false",
      sdk_published: "true",
      core_published: "true",
      cli_published: "true",
      release_missing: "false",
    });
    expect(run.summary).toContain("| v2.0.0 release | `present` |");
  });
});

describe("scripts/bump-version.mjs", () => {
  const bump = (args: string[]): { status: number; stdout: string; stderr: string } => {
    try {
      const stdout = execFileSync(
        process.execPath,
        [join(repoRoot, "scripts", "bump-version.mjs"), ...args],
        { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      return { status: 0, stdout, stderr: "" };
    } catch (error) {
      const failure = error as { status?: number; stdout?: string; stderr?: string };
      return { status: failure.status ?? 1, stdout: failure.stdout ?? "", stderr: failure.stderr ?? "" };
    }
  };
  const directories = [".", "packages/sdk", "packages/core", "packages/cli"];

  it("moves the SDK, core, CLI and root manifests plus every internal pin on a dry run", () => {
    const before = directories.map((directory) =>
      readFileSync(join(repoRoot, directory, "package.json"), "utf8"),
    );

    const result = bump(["0.0.0-test.dry-run", "--dry-run"]);
    expect(result.stderr).toContain("is not a version");
    expect(result.status).toBe(1);

    const next = `${Number(root.version?.split(".")[0]) + 1}.0.0`;
    const planned = bump([next, "--dry-run"]);
    expect(planned.status).toBe(0);
    for (const directory of directories) {
      expect(planned.stdout).toContain(
        `version:bump: ${directory === "." ? "package.json" : `${directory}/package.json`}`,
      );
    }
    expect(planned.stdout).toContain("packages/core/package.json @thaodangspace/argos-sdk");
    expect(planned.stdout).toContain("packages/cli/package.json @thaodangspace/argos-core");
    expect(planned.stdout).not.toContain("packages/web");
    expect(planned.stdout).toContain("dry run; nothing written");

    const after = directories.map((directory) =>
      readFileSync(join(repoRoot, directory, "package.json"), "utf8"),
    );
    expect(after).toEqual(before);
  });

  it("accepts patch, minor, and major relative to the current version", () => {
    const [major = 0, minor = 0, patch = 0] = (root.version ?? "0.0.0").split(".").map(Number);
    expect(bump(["patch", "--dry-run"]).stdout).toContain(`${major}.${minor}.${patch + 1}`);
    expect(bump(["minor", "--dry-run"]).stdout).toContain(`${major}.${minor + 1}.0`);
    expect(bump(["major", "--dry-run"]).stdout).toContain(`${major + 1}.0.0`);
  });

  it("is idempotent and wired to npm run version:bump", () => {
    expect(root.scripts?.["version:bump"]).toBe("node scripts/bump-version.mjs");
    const result = bump([`v${root.version}`, "--dry-run"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("nothing to do");
  });

  it("refuses a missing or malformed target", () => {
    expect(bump(["--dry-run"]).stderr).toContain("missing version");
    expect(bump(["1.2", "--dry-run"]).stderr).toContain("is not a version");
    expect(bump(["1.2.3", "--nope"]).stderr).toContain("unknown flag");
  });
});
