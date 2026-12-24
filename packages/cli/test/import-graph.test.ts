/**
 * Phase 18 CLI import-graph and package boundary guard.
 *
 * The v2 CLI is an RPC/offline client: it reaches only the five narrow v2 core subpaths, opens no
 * socket or SQLite, imports no durable/git/adapter runtime, and spawns a process only in the
 * detached daemon launcher. The retired v1 command dispatcher, server startup and UI assets are
 * absent from source and manifest.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const cliRoot = fileURLToPath(new URL("..", import.meta.url));
const cliSource = join(cliRoot, "src");
const coreRoot = fileURLToPath(new URL("../../core", import.meta.url));

function sourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) files.push(...sourceFiles(path));
    else if (entry.endsWith(".ts")) files.push(path);
  }
  return files;
}

function specifiers(text: string): string[] {
  return [...text.matchAll(/(?:from\s+|import\s*\(\s*)["']([^"']+)["']/g)]
    .map((match) => match[1])
    .filter((value): value is string => value !== undefined);
}

const ALLOWED_CORE_SUBPATHS = new Set([
  "@thaodangspace/argos-core/v2/contracts",
  "@thaodangspace/argos-core/v2/errors",
  "@thaodangspace/argos-core/v2/evaluator",
  "@thaodangspace/argos-core/v2/rpc",
  "@thaodangspace/argos-core/v2/daemon",
]);

describe("CLI v2 import graph", () => {
  it("retires v1 commands, server startup, packs, templates and UI assets", () => {
    expect(readdirSync(cliSource).sort()).toEqual(["index.test.ts", "index.ts", "v2"]);
    for (const retired of [
      "commands",
      "packs",
      "args.ts",
      "main.ts",
      "output.ts",
      "rpc-command.ts",
      "ui-dir.ts",
    ]) {
      expect(existsSync(join(cliSource, retired)), retired).toBe(false);
    }
    expect(existsSync(join(cliRoot, "templates"))).toBe(false);
    expect(existsSync(join(cliRoot, "ui"))).toBe(false);
    expect(existsSync(join(cliRoot, "scripts", "copy-ui.mjs"))).toBe(false);
  });

  it("reaches only the narrow v2 core subpaths and never node:sqlite/node:net or @earendil-works", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(cliSource)) {
      const rel = relative(cliSource, file).split(sep).join("/");
      if (rel.endsWith(".test.ts")) continue;
      for (const specifier of specifiers(readFileSync(file, "utf8"))) {
        if (specifier.startsWith(".") || specifier.startsWith("node:")) continue;
        if (!ALLOWED_CORE_SUBPATHS.has(specifier)) {
          offenders.push(`${rel}: ${specifier}`);
        }
      }
      const text = readFileSync(file, "utf8");
      for (const pattern of [
        /["']node:sqlite["']/,
        /["']node:net["']/,
        /from\s+["']@earendil-works\//,
        /from\s+["']@thaodangspace\/argos-core["']/,
        /from\s+["']@thaodangspace\/argos-core\/(?:durable|git|hc|rex|paseo|rpc|playbook|engine|view)/,
      ]) {
        if (pattern.test(text)) offenders.push(`${rel}: ${pattern}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("spawns a process only from the exact detached daemon launcher", () => {
    const offenders = sourceFiles(cliSource)
      .filter((file) => relative(cliSource, file).split(sep).join("/") !== "v2/spawn.ts")
      .filter((file) => /["']node:child_process["']/.test(readFileSync(file, "utf8")))
      .map((file) => relative(cliSource, file).split(sep).join("/"));
    expect(offenders).toEqual([]);
  });

  it("publishes only the public v2 CLI entry with precise manifest metadata", () => {
    const manifest = JSON.parse(readFileSync(join(cliRoot, "package.json"), "utf8")) as {
      readonly exports?: Record<string, { readonly types?: string; readonly import?: string }>;
      readonly files?: readonly string[];
      readonly bin?: Record<string, string>;
      readonly dependencies?: Readonly<Record<string, string>>;
      readonly scripts?: Readonly<Record<string, string>>;
      readonly private?: boolean;
      readonly publishConfig?: { readonly access?: string };
    };
    expect(Object.keys(manifest.exports ?? {})).toEqual(["."]);
    expect(manifest.exports?.["."]).toEqual({
      types: "./dist/index.d.ts",
      import: "./dist/index.js",
    });
    expect(manifest.files).toEqual(["dist", "!dist/.tsbuildinfo"]);
    expect(manifest.bin?.["argos"]).toBe("dist/index.js");
    const coreManifest = JSON.parse(readFileSync(join(coreRoot, "package.json"), "utf8")) as {
      readonly version?: string;
    };
    expect(manifest.dependencies).toEqual({
      "@thaodangspace/argos-core": coreManifest.version,
    });
    expect(manifest.scripts?.["prepublishOnly"]).toBe(
      "node ../../scripts/check-version.mjs --require-v2-release && npm run build",
    );
    expect(manifest.private).toBeUndefined();
    expect(manifest.publishConfig?.access).toBe("public");
  });

  it("publishes only the narrow v2 core export map", () => {
    const manifest = JSON.parse(readFileSync(join(coreRoot, "package.json"), "utf8")) as {
      readonly exports?: Record<string, unknown>;
    };
    expect(Object.keys(manifest.exports ?? {}).sort()).toEqual([
      ".",
      "./v2/contracts",
      "./v2/daemon",
      "./v2/errors",
      "./v2/evaluator",
      "./v2/rpc",
    ]);
  });

  it("ships an executable public entry with a shebang", () => {
    const entry = join(cliRoot, "dist", "index.js");
    const source = readFileSync(join(cliSource, "index.ts"), "utf8");
    expect(source.startsWith("#!/usr/bin/env node")).toBe(true);
    if (statSync(entry, { throwIfNoEntry: false }) !== undefined) {
      expect((statSync(entry).mode & 0o111) !== 0).toBe(true);
      expect(readFileSync(entry, "utf8").startsWith("#!")).toBe(true);
    }
  });
});
