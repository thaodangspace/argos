/**
 * Global setup for `npm run test:v2:release`: pack the three candidate tarballs from this built
 * tree and install them into one disposable fixture. Nothing touches the user's home, npm cache,
 * global installs or v1 state; the fixture and its metadata file are removed by the returned
 * teardown function.
 */

import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SDK = "@thaodangspace/argos-sdk";
const CORE = "@thaodangspace/argos-core";
const CLI = "@thaodangspace/argos";

const repoRoot = fileURLToPath(new URL("../../../../../..", import.meta.url));

export default async function setup(): Promise<() => Promise<void>> {
  const root = realpathSync(mkdtempSync(join("/tmp", "argos-v2-release-dist-")));
  chmodSync(root, 0o700);
  const cleanup = async (): Promise<void> => {
    rmSync(root, { recursive: true, force: true });
  };
  try {
    const toolHome = join(root, "tool-home");
    const npmCache = join(toolHome, "npm-cache");
    mkdirSync(toolHome, { mode: 0o700 });
    mkdirSync(npmCache, { mode: 0o700 });
    const npmEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: toolHome,
      TMPDIR: join(root, "tmp"),
      npm_config_cache: npmCache,
      npm_config_userconfig: join(toolHome, "npmrc"),
      npm_config_update_notifier: "false",
      npm_config_fund: "false",
      npm_config_audit: "false",
    };
    mkdirSync(join(root, "tmp"), { mode: 0o700 });
    const tarballDir = join(root, "tarballs");
    mkdirSync(tarballDir, { mode: 0o700 });
    const packedText = execFileSync(
      "npm",
      ["pack", "-w", SDK, "-w", CORE, "-w", CLI, "--pack-destination", tarballDir, "--json"],
      { cwd: repoRoot, env: npmEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    const packed = JSON.parse(packedText) as Array<{
      readonly name: string;
      readonly version: string;
      readonly filename: string;
      readonly integrity?: string;
    }>;
    const byName = new Map(packed.map((entry) => [entry.name, entry]));
    for (const name of [SDK, CORE, CLI]) {
      const entry = byName.get(name);
      if (entry === undefined) throw new Error(`npm pack did not produce ${name}`);
      if (!entry.filename.endsWith(".tgz")) throw new Error(`npm pack produced an unexpected file for ${name}`);
    }
    const sdk = byName.get(SDK);
    const core = byName.get(CORE);
    const cli = byName.get(CLI);
    if (sdk === undefined || core === undefined || cli === undefined) {
      throw new Error("npm pack did not produce all three candidate tarballs");
    }
    if (sdk.version !== core.version || core.version !== cli.version) {
      throw new Error("candidate tarball versions disagree; run npm run version:check");
    }
    const fixture = join(root, "fixture");
    mkdirSync(fixture, { mode: 0o700 });
    execFileSync(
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
        join(tarballDir, sdk.filename),
        join(tarballDir, core.filename),
        join(tarballDir, cli.filename),
      ],
      {
        cwd: fixture,
        env: npmEnv,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const fixtureModules = join(fixture, "node_modules");
    const sdkDir = join(fixtureModules, ...SDK.split("/"));
    const coreDir = join(fixtureModules, ...CORE.split("/"));
    const cliDir = join(fixtureModules, ...CLI.split("/"));
    const entry = join(cliDir, "dist", "index.js");
    const bin = join(fixtureModules, ".bin", "argos");
    const metadataPath = join(root, "candidate.json");
    const metadata = {
      root,
      fixture,
      bin,
      entry,
      sdk: sdkDir,
      core: coreDir,
      cli: cliDir,
      version: cli.version,
      tarballs: [sdk.filename, core.filename, cli.filename].map((filename) => join(tarballDir, filename)),
      integrity: {
        sdk: sdk.integrity ?? null,
        core: core.integrity ?? null,
        cli: cli.integrity ?? null,
      },
    };
    writeFileSync(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600 });
    chmodSync(metadataPath, 0o600);
    readFileSync(metadataPath, "utf8");
    process.env["ARGOS_V2_RELEASE_FIXTURE"] = metadataPath;
    return cleanup;
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}
