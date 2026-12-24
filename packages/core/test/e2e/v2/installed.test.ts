/**
 * Phase 19 installed-distribution release check: pack/install the candidate SDK, core and CLI
 * tarballs (global setup), then drive only the installed `argos` executable and installed SDK
 * against disposable default and custom v2 homes. No development-checkout CLI, real hc core,
 * user home or v1 state is used.
 */

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  ReleaseHarness,
  fileMode,
  loadInstalledCandidate,
  prepareV2Home,
  privateDir,
  releaseEnv,
  sleep,
  WORKER_FREE_WORKFLOW,
  type InstalledCandidate,
} from "./fixtures/release-support.js";

const repoRoot = fileURLToPath(new URL("../../../../..", import.meta.url));
const harness = new ReleaseHarness();

afterEach(async () => {
  await harness.cleanup();
});

function writeWorkflow(project: string): void {
  writeFileSync(join(project, "workflow.ts"), WORKER_FREE_WORKFLOW, { mode: 0o600 });
  chmodSync(join(project, "workflow.ts"), 0o600);
}

async function waitAndAssertCompleted(
  candidate: InstalledCandidate,
  env: NodeJS.ProcessEnv,
  cwd: string,
  runId: string,
  goal: string,
  extraArgs: readonly string[] = [],
): Promise<void> {
  const waited = await harness.runCli(
    candidate,
    ["wait", runId, ...extraArgs, "--timeout", "30s", "--json"],
    { cwd, env },
  );
  expect(waited.code, waited.stderr).toBe(0);
  const terminal = JSON.parse(waited.stdout) as Record<string, unknown>;
  expect(terminal["runId"]).toBe(runId);
  expect(terminal["status"]).toBe("completed");
  expect(terminal["terminal"]).toBe(true);
  expect(terminal["result"]).toEqual({ goal });
}

describe("Phase 19 installed candidate distribution", () => {
  it("installs the three candidate tarballs and typechecks the installed SDK example", () => {
    const candidate = loadInstalledCandidate();
    expect(candidate.version).toMatch(/^\d+\.\d+\.\d+$/u);
    expect(existsSync(candidate.entry), "installed CLI entry is missing").toBe(true);
    expect(existsSync(candidate.bin), "installed argos bin is missing").toBe(true);
    expect(lstatSync(candidate.bin).isFile() || lstatSync(candidate.bin).isSymbolicLink()).toBe(true);
    expect((lstatSync(candidate.entry).mode & 0o111) !== 0, "installed CLI bin is not executable").toBe(true);
    expect(readFileSync(candidate.entry, "utf8").startsWith("#!")).toBe(true);
    for (const pkg of [candidate.sdk, candidate.core, candidate.cli]) {
      const manifest = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")) as {
        readonly name?: string;
        readonly version?: string;
      };
      expect(manifest.version).toBe(candidate.version);
      expect(manifest.name).toMatch(/^@thaodangspace\/argos(?:-sdk|-core)?$/u);
    }
    for (const asset of [
      "assets/v2/helper.mjs",
      "assets/v2/native.c",
      "assets/v2/argos-sdk.d.ts",
      "assets/v2/argos-sdk-runtime.js",
    ]) {
      expect(existsSync(join(candidate.core, asset)), `installed core missing ${asset}`).toBe(true);
    }
    // No v1 UI, schedule, Paseo or Rex package in the installed dependency graph.
    const installedGraph = [
      ...Object.keys(
        (JSON.parse(readFileSync(join(candidate.core, "package.json"), "utf8")) as {
          readonly dependencies?: Record<string, string>;
        }).dependencies ?? {},
      ),
      ...Object.keys(
        (JSON.parse(readFileSync(join(candidate.cli, "package.json"), "utf8")) as {
          readonly dependencies?: Record<string, string>;
        }).dependencies ?? {},
      ),
    ];
    for (const forbidden of ["@getpaseo/client", "croner", "yaml", "svelte", "tailwindcss", "argos-web"]) {
      expect(installedGraph).not.toContain(forbidden);
    }

    const typecheckRoot = privateDir(join(harness.makeRoot("argos-v2-p19-sdk-"), "typecheck"));
    symlinkSync(join(candidate.fixture, "node_modules"), join(typecheckRoot, "node_modules"), "dir");
    copyFileSync(join(repoRoot, "packages/sdk/examples/review.ts"), join(typecheckRoot, "review.ts"));
    chmodSync(join(typecheckRoot, "review.ts"), 0o600);
    const tsc = join(candidate.fixture, "node_modules", "typescript", "bin", "tsc");
    expect(existsSync(tsc), "installed TypeScript compiler is missing").toBe(true);
    const typecheck = spawnSync(
      process.execPath,
      [
        tsc,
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
      {
        cwd: typecheckRoot,
        encoding: "utf8",
        env: releaseEnv({ base: typecheckRoot }),
      },
    );
    expect(typecheck.status, `${typecheck.stdout}${typecheck.stderr}`).toBe(0);
    const runtimeImport = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        [
          "import { workflow, z } from '@thaodangspace/argos-sdk';",
          "const def = workflow({ input: z.object({ goal: z.string() }), async run(_ctx, { goal }) { return { goal }; } });",
          "if (typeof def.run !== 'function' || def.input.descriptor.kind !== 'object') process.exit(1);",
        ].join(" "),
      ],
      {
        cwd: typecheckRoot,
        encoding: "utf8",
        env: releaseEnv({ base: typecheckRoot }),
      },
    );
    expect(runtimeImport.status, `${runtimeImport.stdout}${runtimeImport.stderr}`).toBe(0);
  });

  it(
    "runs a worker-free workflow through the installed CLI on the default v2 home and a new client retrieves the result without manual startup",
    async () => {
      const candidate = loadInstalledCandidate();
      const base = harness.makeRoot("argos-v2-p19-inst-");
      const homeRoot = privateDir(join(base, "home"));
      const v1Parent = privateDir(join(homeRoot, ".argos"));
      const defaultHome = join(v1Parent, "v2");
      const project = privateDir(join(base, "project"));
      writeWorkflow(project);
      prepareV2Home(defaultHome, project);
      const env = releaseEnv({ base, home: homeRoot });

      const help = await harness.runCli(candidate, ["--help"], { cwd: project, env });
      expect(help.code, help.stderr).toBe(0);
      expect(help.stdout).toContain("argos validate <file|->");
      expect(help.stdout).toContain("argos daemon start|status|stop");
      for (const retired of ["argos serve", "schedule", "paseo", "rex", "worktree", "db stats"]) {
        expect(help.stdout).not.toContain(retired);
      }

      const passive = await harness.runCli(candidate, ["daemon", "status", "--json"], { cwd: project, env });
      expect(passive.code, passive.stderr).toBe(0);
      const passiveStatus = JSON.parse(passive.stdout) as { readonly running: boolean; readonly home: string };
      expect(passiveStatus.running).toBe(false);
      expect(passiveStatus.home).toBe(defaultHome);
      expect(existsSync(join(defaultHome, "daemon.json"))).toBe(false);
      expect(existsSync(join(defaultHome, "argos.sqlite"))).toBe(false);

      const submitted = await harness.runCli(
        candidate,
        [
          "run",
          "workflow.ts",
          "--input-json",
          '{"goal":"installed-default"}',
          "--request-id",
          "p19-installed-default",
          "--json",
        ],
        { cwd: project, env },
      );
      expect(submitted.code, submitted.stderr).toBe(0);
      const admitted = JSON.parse(submitted.stdout) as { readonly runId: string; readonly status: string };
      expect(admitted.runId).toMatch(/^[0-9A-Z]{26}$/u);
      expect(["queued", "running", "waiting", "completed"]).toContain(admitted.status);

      // The author process has exited; a fresh client retrieves the terminal value because the
      // installed CLI auto-started the detached daemon with no inherited terminal.
      await waitAndAssertCompleted(candidate, env, project, admitted.runId, "installed-default");
      const status = await harness.runCli(candidate, ["status", admitted.runId, "--json"], { cwd: project, env });
      expect(status.code, status.stderr).toBe(0);
      expect((JSON.parse(status.stdout) as { run: { status: string } }).run.status).toBe("completed");
      const list = await harness.runCli(candidate, ["ls", "--json"], { cwd: project, env });
      expect(list.code, list.stderr).toBe(0);
      expect((JSON.parse(list.stdout) as { runs: unknown[] }).runs).toHaveLength(1);

      expect(fileMode(defaultHome)).toBe("0700");
      for (const file of [
        "policy.json",
        "argos-v2-identity.json",
        "argos.sqlite",
        "daemon.token",
        "daemon.json",
      ]) {
        expect(existsSync(join(defaultHome, file)), file).toBe(true);
        expect(fileMode(join(defaultHome, file)), file).toBe("0600");
      }
      expect(readFileSync(join(defaultHome, "daemon.json"), "utf8")).not.toContain(
        readFileSync(join(defaultHome, "daemon.token"), "utf8").trim(),
      );
      expect(existsSync(join(v1Parent, "token")), "default v2 home wrote a v1 token").toBe(false);

      const stopped = await harness.runCli(candidate, ["daemon", "stop", "--json"], { cwd: project, env });
      expect(stopped.code, stopped.stderr).toBe(0);
      const stopInfo = JSON.parse(stopped.stdout) as {
        readonly running: boolean;
        readonly stopped: boolean;
        readonly pid: number;
      };
      expect(stopInfo).toMatchObject({ running: false, stopped: true });
      await harness.waitPidDead(stopInfo.pid);
      for (let attempt = 0; attempt < 40 && existsSync(join(defaultHome, "daemon.sock")); attempt += 1) {
        await sleep(25);
      }
      expect(existsSync(join(defaultHome, "daemon.sock"))).toBe(false);
    },
  );

  it(
    "runs on a custom ARGOS_V2_HOME and an explicit --home without touching the default v2 home or a v1 sentinel path",
    async () => {
      const candidate = loadInstalledCandidate();
      const base = harness.makeRoot("argos-v2-p19-custom-");
      const homeRoot = privateDir(join(base, "home"));
      const project = privateDir(join(base, "project"));
      writeWorkflow(project);

      const customHome = join(base, "custom-v2");
      prepareV2Home(customHome, project);
      const v1Absent = join(base, "v1-home-absent");
      const env = releaseEnv({
        base,
        home: homeRoot,
        extra: { ARGOS_V2_HOME: customHome, ARGOS_HOME: v1Absent },
      });
      const submitted = await harness.runCli(
        candidate,
        [
          "run",
          "workflow.ts",
          "--input-json",
          '{"goal":"installed-custom"}',
          "--request-id",
          "p19-installed-custom",
          "--json",
        ],
        { cwd: project, env },
      );
      expect(submitted.code, submitted.stderr).toBe(0);
      const admitted = JSON.parse(submitted.stdout) as { readonly runId: string };
      await waitAndAssertCompleted(candidate, env, project, admitted.runId, "installed-custom");
      expect(existsSync(join(homeRoot, ".argos", "v2")), "custom home wrote default v2 state").toBe(false);
      expect(existsSync(v1Absent), "custom home wrote a v1 ARGOS_HOME path").toBe(false);
      expect(fileMode(customHome)).toBe("0700");
      expect(fileMode(join(customHome, "argos.sqlite"))).toBe("0600");
      const stopped = await harness.runCli(candidate, ["daemon", "stop", "--json"], { cwd: project, env });
      expect(stopped.code, stopped.stderr).toBe(0);

      const flagHome = join(base, "flag-v2");
      prepareV2Home(flagHome, project);
      const flagEnv = releaseEnv({ base, home: homeRoot });
      const flagSubmit = await harness.runCli(
        candidate,
        [
          "run",
          "workflow.ts",
          "--input-json",
          '{"goal":"installed-flag"}',
          "--request-id",
          "p19-installed-flag",
          "--home",
          flagHome,
          "--json",
        ],
        { cwd: project, env: flagEnv },
      );
      expect(flagSubmit.code, flagSubmit.stderr).toBe(0);
      const flagAdmitted = JSON.parse(flagSubmit.stdout) as { readonly runId: string };
      await waitAndAssertCompleted(candidate, flagEnv, project, flagAdmitted.runId, "installed-flag", [
        "--home",
        flagHome,
      ]);
      expect(existsSync(join(homeRoot, ".argos", "v2")), "explicit --home wrote default v2 state").toBe(false);
      expect(fileMode(join(flagHome, "argos.sqlite"))).toBe("0600");
      const flagStop = await harness.runCli(
        candidate,
        ["daemon", "stop", "--home", flagHome, "--json"],
        { cwd: project, env: flagEnv },
      );
      expect(flagStop.code, flagStop.stderr).toBe(0);
    },
  );
});
