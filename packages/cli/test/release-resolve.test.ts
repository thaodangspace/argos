/**
 * Offline unit coverage for scripts/release-resolve.mjs: package presence classification is
 * fail-closed except for an explicit registry not-found, and release resolution handles present,
 * absent, partial, repair and dry-run states without any registry or GitHub network call.
 */

import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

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
