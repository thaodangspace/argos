/**
 * Offline unit coverage for scripts/release-resolve.mjs: package presence classification is
 * fail-closed except for an explicit registry not-found, and release resolution handles present,
 * absent, partial, repair and dry-run states without any registry or GitHub network call.
 */

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const resolverUrl = pathToFileURL(join(repoRoot, "scripts", "release-resolve.mjs")).href;

interface NpmResult {
  readonly status: number | null;
  readonly signal: string | null;
  readonly error: Error | null;
  readonly stdout: string;
  readonly stderr: string;
}

interface ResolverModule {
  readonly SDK: string;
  readonly CORE: string;
  readonly CLI: string;
  readonly ReleaseResolveError: new (message: string) => Error;
  readonly npmViewArgs: (name: string, version: string) => string[];
  readonly classifyNpmViewResult: (
    result: NpmResult,
    identity: { readonly name: string; readonly version: string },
  ) => "present" | "absent";
  readonly probePackagePublished: (
    name: string,
    version: string,
    options?: { readonly runNpm?: (args: string[]) => NpmResult },
  ) => boolean;
  readonly probeReleaseMissing: (
    tag: string,
    options?: { readonly runGh?: (args: string[]) => NpmResult },
  ) => boolean;
  readonly VERIFY_PUBLISHED_ATTEMPTS: number;
  readonly VERIFY_PUBLISHED_INTERVAL_MS: number;
  readonly waitForPublishedVersion: (
    name: string,
    version: string,
    options?: {
      readonly attempts?: number;
      readonly intervalMs?: number;
      readonly probe?: (name: string, version: string) => boolean;
      readonly sleep?: (ms: number) => void;
    },
  ) => { readonly verified: boolean; readonly attempts: number };
  readonly resolveRelease: (input: {
    readonly version: string;
    readonly refType?: string;
    readonly refName?: string;
    readonly dryRun?: boolean;
    readonly probePackage: (name: string, version: string) => boolean;
    readonly probeRelease: (tag: string) => boolean;
  }) => {
    readonly version: string;
    readonly tag: string;
    readonly dry_run: boolean;
    readonly enabled: boolean;
    readonly publish_sdk: boolean;
    readonly publish_core: boolean;
    readonly publish_cli: boolean;
    readonly sdk_published: boolean;
    readonly core_published: boolean;
    readonly cli_published: boolean;
    readonly release_missing: boolean;
  };
}

const loadResolver = async (): Promise<ResolverModule> =>
  (await import(resolverUrl)) as ResolverModule;

function npmResult(overrides: Partial<NpmResult>): NpmResult {
  return {
    status: 0,
    signal: null,
    error: null,
    stdout: "",
    stderr: "",
    ...overrides,
  };
}

describe("release resolver npm presence classification", () => {
  it("treats only an explicit registry not-found as absent", async () => {
    const resolver = await loadResolver();
    const identity = { name: resolver.SDK, version: "2.0.0" };

    expect(
      resolver.classifyNpmViewResult(npmResult({ stdout: '"2.0.0"\n' }), identity),
    ).toBe("present");
    expect(
      resolver.classifyNpmViewResult(
        npmResult({
          status: 1,
          stderr:
            "npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/x - Not found\nnpm error 404 '@thaodangspace/argos-sdk@2.0.0' is not in this registry.\n",
        }),
        identity,
      ),
    ).toBe("absent");
    expect(
      resolver.classifyNpmViewResult(
        npmResult({
          status: 1,
          stderr:
            "npm ERR! code ETARGET\nnpm ERR! notarget No matching version found for @thaodangspace/argos-sdk@2.0.0.\n",
        }),
        identity,
      ),
    ).toBe("absent");
  });

  it("fails closed on auth, transport, malformed and unexpected responses", async () => {
    const resolver = await loadResolver();
    const identity = { name: resolver.SDK, version: "2.0.0" };
    const failures: NpmResult[] = [
      npmResult({
        status: 1,
        stderr: "npm error code E401\nnpm error 401 Unauthorized - GET https://registry.npmjs.org/x\n",
      }),
      npmResult({
        status: 1,
        stderr:
          "npm error code E401\nnpm error 404 Not Found - GET https://registry.npmjs.org/x - is not in this registry\n",
      }),
      npmResult({
        status: 1,
        stderr: "npm error code E403\nnpm error 403 Forbidden\n",
      }),
      npmResult({
        status: 1,
        stderr: "npm error code ETIMEDOUT\nnpm error network request to registry failed\n",
      }),
      npmResult({
        status: 1,
        stderr: "npm error code EAI_AGAIN\nnpm error getaddrinfo EAI_AGAIN registry.npmjs.org\n",
      }),
      npmResult({ status: 1, stderr: "npm error code E404\nnpm error something unexpected\n" }),
      npmResult({ status: 1, stderr: "unexpected failure without a code\n" }),
      npmResult({ status: 0, stdout: "2.0.0\n" }),
      npmResult({ status: 0, stdout: "" }),
      npmResult({ status: 0, stdout: '"1.0.0"\n' }),
      npmResult({ status: 0, stdout: "null\n" }),
      npmResult({ status: null, signal: "SIGTERM", stderr: "killed" }),
      npmResult({ status: null, error: new Error("spawn npm ENOENT") }),
    ];
    for (const result of failures) {
      expect(
        () => resolver.classifyNpmViewResult(result, identity),
        JSON.stringify(result),
      ).toThrow(resolver.ReleaseResolveError);
    }
  });

  it("queries the registry with --prefer-online and returns boolean presence", async () => {
    const resolver = await loadResolver();
    const calls: string[][] = [];
    const present = resolver.probePackagePublished(resolver.CORE, "2.0.0", {
      runNpm: (args) => {
        calls.push(args);
        return npmResult({ stdout: '"2.0.0"\n' });
      },
    });
    expect(present).toBe(true);
    expect(calls).toEqual([resolver.npmViewArgs(resolver.CORE, "2.0.0")]);
    expect(calls[0]).toContain("--prefer-online");
    expect(calls[0]).toContain("--json");
    expect(resolver.npmViewArgs(resolver.CORE, "2.0.0")).toEqual([
      "view",
      `${resolver.CORE}@2.0.0`,
      "version",
      "--prefer-online",
      "--json",
    ]);

    const absent = resolver.probePackagePublished(resolver.CORE, "2.0.0", {
      runNpm: () =>
        npmResult({
          status: 1,
          stderr: "npm error code E404\nnpm error 404 '@thaodangspace/argos-core@2.0.0' is not in this registry.\n",
        }),
    });
    expect(absent).toBe(false);
  });

  it("classifies the GitHub release lookup fail-closed as well", async () => {
    const resolver = await loadResolver();
    expect(
      resolver.probeReleaseMissing("v2.0.0", { runGh: () => npmResult({ status: 0 }) }),
    ).toBe(false);
    expect(
      resolver.probeReleaseMissing("v2.0.0", {
        runGh: () => npmResult({ status: 1, stderr: "release not found\n" }),
      }),
    ).toBe(true);
    expect(
      resolver.probeReleaseMissing("v2.0.0", {
        runGh: () => npmResult({ status: 1, stderr: "HTTP 404: Not Found\n" }),
      }),
    ).toBe(true);
    expect(() =>
      resolver.probeReleaseMissing("v2.0.0", {
        runGh: () => npmResult({ status: 1, stderr: "HTTP 401: Unauthorized\n" }),
      }),
    ).toThrow(resolver.ReleaseResolveError);
  });
});

describe("release resolver state transitions", () => {
  const probeFor = (states: Readonly<Record<string, boolean>>) =>
    (name: string): boolean => {
      const value = states[name];
      if (value === undefined) throw new Error(`unexpected package probe ${name}`);
      return value;
    };

  it("computes all-present, all-absent, partial, repair and dry-run results", async () => {
    const resolver = await loadResolver();
    const allPresent = {
      [resolver.SDK]: true,
      [resolver.CORE]: true,
      [resolver.CLI]: true,
    };
    const allAbsent = {
      [resolver.SDK]: false,
      [resolver.CORE]: false,
      [resolver.CLI]: false,
    };
    const partial = {
      [resolver.SDK]: true,
      [resolver.CORE]: false,
      [resolver.CLI]: false,
    };

    const present = resolver.resolveRelease({
      version: "2.0.0",
      probePackage: probeFor(allPresent),
      probeRelease: () => false,
    });
    expect(present).toMatchObject({
      version: "2.0.0",
      tag: "v2.0.0",
      enabled: false,
      publish_sdk: false,
      publish_core: false,
      publish_cli: false,
      sdk_published: true,
      core_published: true,
      cli_published: true,
      release_missing: false,
      dry_run: false,
    });

    const absent = resolver.resolveRelease({
      version: "2.0.0",
      probePackage: probeFor(allAbsent),
      probeRelease: () => true,
    });
    expect(absent).toMatchObject({
      enabled: true,
      publish_sdk: true,
      publish_core: true,
      publish_cli: true,
      sdk_published: false,
      core_published: false,
      cli_published: false,
      release_missing: true,
    });

    const repaired = resolver.resolveRelease({
      version: "2.0.0",
      probePackage: probeFor(partial),
      probeRelease: () => false,
    });
    expect(repaired).toMatchObject({
      enabled: true,
      publish_sdk: false,
      publish_core: true,
      publish_cli: true,
      sdk_published: true,
      core_published: false,
      cli_published: false,
      release_missing: false,
    });
    // Repair when everything is live but the GitHub release is missing.
    const releaseRepair = resolver.resolveRelease({
      version: "2.0.0",
      probePackage: probeFor(allPresent),
      probeRelease: () => true,
    });
    expect(releaseRepair).toMatchObject({
      enabled: true,
      publish_sdk: false,
      publish_core: false,
      publish_cli: false,
      release_missing: true,
    });

    const dryRun = resolver.resolveRelease({
      version: "2.0.0",
      dryRun: true,
      probePackage: probeFor(allPresent),
      probeRelease: () => false,
    });
    expect(dryRun).toMatchObject({
      enabled: true,
      publish_sdk: true,
      publish_core: true,
      publish_cli: true,
      sdk_published: true,
      core_published: true,
      cli_published: true,
      release_missing: false,
      dry_run: true,
    });
  });

  it("rejects a mismatched tag and propagates a probe transport failure", async () => {
    const resolver = await loadResolver();
    const allPresent = {
      [resolver.SDK]: true,
      [resolver.CORE]: true,
      [resolver.CLI]: true,
    };
    expect(() =>
      resolver.resolveRelease({
        version: "2.0.0",
        refType: "tag",
        refName: "v2.0.1",
        probePackage: probeFor(allPresent),
        probeRelease: () => false,
      }),
    ).toThrow(/does not match package.json version/u);

    expect(() =>
      resolver.resolveRelease({
        version: "2.0.0",
        probePackage: () => {
          throw new resolver.ReleaseResolveError(
            "npm registry lookup for @thaodangspace/argos-sdk@2.0.0 failed (EAI_AGAIN)",
          );
        },
        probeRelease: () => false,
      }),
    ).toThrow(/EAI_AGAIN|registry lookup/u);
  });
});

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function verifyFixture(): { readonly root: string; readonly stubBin: string; readonly countsPath: string } {
  const root = mkdtempSync(join(tmpdir(), "argos-release-verify-"));
  tempDirs.push(root);
  mkdirSync(join(root, "scripts"), { recursive: true });
  copyFileSync(
    join(repoRoot, "scripts", "release-resolve.mjs"),
    join(root, "scripts", "release-resolve.mjs"),
  );
  writeFileSync(
    join(root, "package.json"),
    `${JSON.stringify({ name: "argos", version: "2.0.0" }, null, 2)}\n`,
  );
  const stubBin = join(root, "stub-bin");
  mkdirSync(stubBin, { recursive: true });
  const countsPath = join(root, "npm-counts.json");
  const npmPath = join(stubBin, "npm");
  writeFileSync(
    npmPath,
    [
      "#!/usr/bin/env node",
      "import { existsSync, readFileSync, writeFileSync } from 'node:fs';",
      "const args = process.argv.slice(2);",
      "const spec = args[1] ?? '';",
      "const match = /^(@[^/]+\\/[^@]+|[^@]+)@(.+)$/.exec(spec);",
      "const name = match ? match[1] : spec;",
      "const version = match ? match[2] : '';",
      "const counts = existsSync(process.env.STUB_COUNTS) ? JSON.parse(readFileSync(process.env.STUB_COUNTS, 'utf8')) : {};",
      "counts[name] = (counts[name] ?? 0) + 1;",
      "writeFileSync(process.env.STUB_COUNTS, JSON.stringify(counts));",
      "const delay = Number(process.env.STUB_DELAY ?? '0');",
      "if (counts[name] <= delay) {",
      "  process.stderr.write('npm error code E404\\nnpm error 404 ' + spec + ' is not in this registry.\\n');",
      "  process.exit(1);",
      "}",
      "process.stdout.write(JSON.stringify(version));",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  chmodSync(npmPath, 0o755);
  return { root, stubBin, countsPath };
}

function runVerifyScript(
  fixture: ReturnType<typeof verifyFixture>,
  delay: number,
  args: readonly string[],
): { readonly status: number | null; readonly stdout: string; readonly stderr: string; readonly counts: Record<string, number> } {
  const result = spawnSync(
    process.execPath,
    [join(fixture.root, "scripts", "release-resolve.mjs"), "--verify-published", ...args],
    {
      cwd: fixture.root,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${fixture.stubBin}:${dirname(process.execPath)}:${process.env["PATH"] ?? ""}`,
        STUB_COUNTS: fixture.countsPath,
        STUB_DELAY: String(delay),
      },
    },
  );
  const counts = existsSync(fixture.countsPath)
    ? (JSON.parse(readFileSync(fixture.countsPath, "utf8")) as Record<string, number>)
    : {};
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "", counts };
}

describe("release resolver delayed registry reads", () => {
  it("retries a delayed published-version read with bounded attempts and sleeps", async () => {
    const resolver = await loadResolver();
    expect(resolver.VERIFY_PUBLISHED_ATTEMPTS).toBe(40);
    expect(resolver.VERIFY_PUBLISHED_INTERVAL_MS).toBe(15_000);
    const sleeps: number[] = [];
    let calls = 0;
    const delayed = resolver.waitForPublishedVersion(resolver.CORE, "2.0.0", {
      attempts: 4,
      intervalMs: 7,
      sleep: (ms) => sleeps.push(ms),
      probe: () => {
        calls += 1;
        return calls >= 3;
      },
    });
    expect(delayed).toEqual({ verified: true, attempts: 3 });
    expect(calls).toBe(3);
    expect(sleeps).toEqual([7, 7]);

    let transientCalls = 0;
    const transient = resolver.waitForPublishedVersion(resolver.SDK, "2.0.0", {
      attempts: 3,
      intervalMs: 0,
      sleep: () => undefined,
      probe: () => {
        transientCalls += 1;
        if (transientCalls === 1) throw new resolver.ReleaseResolveError("E404 not readable yet");
        return true;
      },
    });
    expect(transient).toEqual({ verified: true, attempts: 2 });

    expect(() =>
      resolver.waitForPublishedVersion(resolver.CLI, "2.0.0", {
        attempts: 2,
        intervalMs: 0,
        sleep: () => undefined,
        probe: () => false,
      }),
    ).toThrow(/not readable from npm after 2 attempt\(s\)/u);
  });

  it("runs --verify-published offline with a stub npm, retries delayed reads for all three packages and fails closed when unreadable", () => {
    const fixture = verifyFixture();
    const delayed = runVerifyScript(fixture, 2, ["--attempts", "4", "--interval-ms", "0"]);
    expect(delayed.stderr).toBe("");
    expect(delayed.status).toBe(0);
    expect(delayed.counts).toEqual({
      "@thaodangspace/argos-sdk": 3,
      "@thaodangspace/argos-core": 3,
      "@thaodangspace/argos": 3,
    });
    expect(delayed.stdout).toContain("@thaodangspace/argos-sdk@2.0.0 is live on npm (attempt 3)");
    expect(delayed.stdout).toContain("@thaodangspace/argos-core@2.0.0 is live on npm (attempt 3)");
    expect(delayed.stdout).toContain("@thaodangspace/argos@2.0.0 is live on npm (attempt 3)");

    const failing = verifyFixture();
    const unreadable = runVerifyScript(failing, 99, ["--attempts", "2", "--interval-ms", "0"]);
    expect(unreadable.status).toBe(1);
    expect(unreadable.stderr).toContain("release-resolve:");
    expect(unreadable.stderr).toContain("@thaodangspace/argos-sdk@2.0.0 is not readable from npm after 2 attempt(s)");
    expect(unreadable.counts).toEqual({ "@thaodangspace/argos-sdk": 2 });
  });
});
