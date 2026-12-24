/**
 * Phase 18 distribution import-graph guard for @thaodangspace/argos-core.
 *
 * The shipped core contains only the v2 runtime plus the reviewed herdr-core transport/catalog
 * support modules. The retired v1 YAML engine, scheduler, coordination, Paseo/Rex adapters and
 * browser assets are absent; process creation, sockets, SQLite and @earendil-works imports stay at
 * their named boundaries.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const srcRoot = fileURLToPath(new URL("../../src", import.meta.url));
const coreRoot = fileURLToPath(new URL("../..", import.meta.url));

function sourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) files.push(...sourceFiles(path));
    else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts")) files.push(path);
  }
  return files;
}

function specifiers(text: string): string[] {
  return [...text.matchAll(/(?:from\s+|import\s*\(\s*)["']([^"']+)["']/g)]
    .map((match) => match[1])
    .filter((value): value is string => value !== undefined);
}

function relFromSrc(file: string): string {
  return relative(srcRoot, file).split(sep).join("/");
}

describe("core v2 distribution boundaries", () => {
  it("retires the v1 source trees and keeps only reviewable shared hc support", () => {
    for (const retired of [
      "playbook",
      "engine",
      "durable",
      "paseo",
      "rex",
      "schedule",
      "coordination",
      "git",
      "rpc",
      "view",
      "executor",
    ]) {
      expect(existsSync(join(srcRoot, retired)), retired).toBe(false);
    }
    for (const retiredFile of ["errors.ts", "history.ts", "paths.ts"]) {
      expect(existsSync(join(srcRoot, retiredFile)), retiredFile).toBe(false);
    }
    const hc = sourceFiles(join(srcRoot, "hc")).map(relFromSrc).sort();
    expect(hc).toEqual(["hc/catalog.ts", "hc/client.ts", "hc/port.ts"]);
    const rootEntries = readdirSync(srcRoot).sort();
    expect(rootEntries.filter((entry) => entry !== "index.test.ts")).toEqual([
      "hc",
      "index.ts",
      "v2",
    ]);
  });

  it("imports node:net only from the hc client and the three v2 transport files", () => {
    const allowed = new Set([
      "hc/client.ts",
      "v2/platform/socket.ts",
      "v2/daemon/server.ts",
      "v2/rpc/client.ts",
    ]);
    const offenders = sourceFiles(srcRoot)
      .filter((file) => !allowed.has(relFromSrc(file)))
      .filter((file) => specifiers(readFileSync(file, "utf8")).includes("node:net"))
      .map(relFromSrc);
    expect(offenders).toEqual([]);
  });

  it("imports node:child_process only from the isolated helper launcher", () => {
    const offenders = sourceFiles(srcRoot)
      .filter((file) => relFromSrc(file) !== "v2/platform/helper.ts")
      .filter((file) => specifiers(readFileSync(file, "utf8")).includes("node:child_process"))
      .map(relFromSrc);
    expect(offenders).toEqual([]);
  });

  it("never imports node:sqlite or a retired runtime package from src", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(srcRoot)) {
      const text = readFileSync(file, "utf8");
      for (const specifier of specifiers(text)) {
        if (
          specifier === "node:sqlite" ||
          specifier === "yaml" ||
          specifier === "croner" ||
          specifier === "@getpaseo/client" ||
          specifier.startsWith("@getpaseo/")
        ) {
          offenders.push(`${relFromSrc(file)}: ${specifier}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("restricts @earendil-works imports to src/v2/durable", () => {
    const offenders = sourceFiles(srcRoot)
      .filter((file) => !relFromSrc(file).startsWith("v2/durable/"))
      .filter((file) =>
        specifiers(readFileSync(file, "utf8")).some((name) => name.startsWith("@earendil-works/")),
      )
      .map(relFromSrc);
    expect(offenders).toEqual([]);
  });

  it("keeps the shared hc support modules free of v1 imports", () => {
    const hcFiles = sourceFiles(join(srcRoot, "hc"));
    const offenders: string[] = [];
    for (const file of hcFiles) {
      for (const specifier of specifiers(readFileSync(file, "utf8"))) {
        if (specifier.startsWith(".") && !/^\.\/[a-z]+\.js$/u.test(specifier)) {
          offenders.push(`${relFromSrc(file)}: ${specifier}`);
        }
        if (specifier.includes("playbook") || specifier.includes("errors")) {
          offenders.push(`${relFromSrc(file)}: ${specifier}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("resolves v2 relative imports only inside src/v2 or to the shared hc support files", () => {
    const allowedShared = new Set(["hc/port.js", "hc/client.js", "hc/catalog.js"]);
    const offenders: string[] = [];
    for (const file of sourceFiles(join(srcRoot, "v2"))) {
      for (const specifier of specifiers(readFileSync(file, "utf8"))) {
        if (!specifier.startsWith(".")) continue;
        const target = relative(srcRoot, join(dirname(file), specifier.split(sep).join("/")))
          .split(sep)
          .join("/");
        if (target.startsWith("v2/")) continue;
        if (allowedShared.has(target)) continue;
        offenders.push(`${relFromSrc(file)}: ${specifier} -> ${target}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("publishes only the package identity and the five narrow v2 ESM subpaths", () => {
    const rootIndex = readFileSync(join(srcRoot, "index.ts"), "utf8");
    expect(rootIndex).toContain('PACKAGE_NAME = "@thaodangspace/argos-core"');
    expect(specifiers(rootIndex)).toEqual([]);
    expect(rootIndex).not.toMatch(/durable|playbook|engine|paseo|rex|rpc\/server|node:/u);

    const manifest = JSON.parse(readFileSync(join(coreRoot, "package.json"), "utf8")) as {
      readonly exports?: Record<string, { readonly types?: string; readonly import?: string }>;
      readonly files?: readonly string[];
      readonly dependencies?: Readonly<Record<string, string>>;
    };
    expect(Object.keys(manifest.exports ?? {}).sort()).toEqual([
      ".",
      "./v2/contracts",
      "./v2/daemon",
      "./v2/errors",
      "./v2/evaluator",
      "./v2/rpc",
    ]);
    for (const [subpath, entry] of Object.entries(manifest.exports ?? {})) {
      expect(entry.types, subpath).toMatch(/^\.\/dist\/.*\.d\.ts$/u);
      expect(entry.import, subpath).toMatch(/^\.\/dist\/.*\.js$/u);
    }
    expect(manifest.files).toEqual([
      "dist",
      "assets/v2/helper.mjs",
      "assets/v2/native.c",
      "assets/v2/argos-sdk.d.ts",
      "assets/v2/argos-sdk-runtime.js",
      "!dist/.tsbuildinfo",
    ]);
    expect(Object.keys(manifest.dependencies ?? {}).sort()).toEqual([
      "@earendil-works/chord",
      "@earendil-works/pi-ai",
      "@earendil-works/pi-durable",
      "@thaodangspace/argos-sdk",
      "typescript",
      "zod",
    ]);
    for (const [name, version] of Object.entries(manifest.dependencies ?? {})) {
      expect(version, name).toMatch(/^\d+\.\d+\.\d+$/u);
    }
  });
});
