/**
 * Public `argos` bin entry: a global install (`npm i -g`, `npm link`, Homebrew prefix) runs the
 * executable through a symlink, so `process.argv[1]` keeps the symlink path while
 * `import.meta.url` is the resolved module path and the entry check must realpath both.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

const distIndex = fileURLToPath(new URL("../dist/index.js", import.meta.url));

let directory: string | undefined;

function privateEnv(root: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    HOME: root,
    TMPDIR: root,
    ARGOS_V2_HOME: join(root, "v2"),
    LANG: "C",
    LC_ALL: "C",
    TZ: "UTC",
  };
}

afterEach(() => {
  if (directory === undefined) return;
  rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

describe("bin entry", () => {
  it.skipIf(process.platform === "win32")(
    "runs the v2 CLI when invoked through a symlink (global install / npm link)",
    () => {
      expect(existsSync(distIndex), "run `npm run build` first").toBe(true);
      directory = mkdtempSync(join(tmpdir(), "argos-entry-"));
      const link = join(directory, "argos");
      symlinkSync(distIndex, link);

      const result = spawnSync(process.execPath, [link, "--help"], {
        encoding: "utf8",
        env: privateEnv(directory),
      });

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("argos validate");
      expect(result.stdout).toContain("argos run");
      expect(result.stdout).toContain("argos wait");
      expect(result.stdout).toContain("argos daemon start|status|stop");
      expect(result.stdout).not.toContain("argos serve");
      expect(result.stdout).not.toContain("schedule");
      expect(result.stdout).not.toContain("paseo");
      expect(result.stdout).not.toContain("rex");
    },
  );

  it("documents only v2 commands and writes no home state for --help", () => {
    expect(existsSync(distIndex), "run `npm run build` first").toBe(true);
    directory = mkdtempSync(join(tmpdir(), "argos-entry-help-"));
    const env = privateEnv(directory);

    const result = spawnSync(process.execPath, [distIndex, "--help"], { encoding: "utf8", env });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("argos validate <file|->");
    expect(result.stdout).toContain("argos daemon start|status|stop");
    expect(result.stderr).toBe("");
    expect(readdirSync(directory)).toEqual([]);
  });

  it("does not run the CLI when the module is imported and exposes the v2 dispatcher", async () => {
    const module = await import("../src/index.js");
    expect(module.CLI_NAME).toBe("argos");
    expect(typeof module.runV2Cli).toBe("function");
    expect(process.exitCode ?? 0).toBe(0);
  });
});
