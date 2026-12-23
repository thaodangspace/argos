/**
 * Import-graph guard (FR2/FR3): the CLI is an HTTP client. Only `commands/serve.ts` may reach the
 * one-storage-owner module (`@thaodangspace\/argos-core/rpc/server`), and no CLI source may import the durable host,
 * the git port, the SQLite driver, or a `@earendil-works/*` package.
 *
 * The core `@thaodangspace\/argos-core/rpc` barrel is checked too: it must stay importable by the CLI/plugin without
 * pulling durable code.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const cliRoot = fileURLToPath(new URL("..", import.meta.url));
const cliSource = join(cliRoot, "src");
const coreRpc = fileURLToPath(new URL("../../core/src/rpc", import.meta.url));

function sourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) files.push(...sourceFiles(path));
    else if (entry.endsWith(".ts")) files.push(path);
  }
  return files;
}

describe("CLI import graph", () => {
  it("never imports the durable host, git, SQLite, or an @earendil-works package", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(cliSource)) {
      const text = readFileSync(file, "utf8");
      const forbidden = [
        /from\s+["']@thaodangspace\/argos-core\/durable/,
        /from\s+["']@thaodangspace\/argos-core\/git/,
        /["']node:sqlite["']/,
        // The CLI is an HTTP client: opening a socket of its own is the transport's job.
        /["']node:net["']/,
        /from\s+["']@earendil-works\//,
      ];
      for (const pattern of forbidden) {
        if (pattern.test(text)) offenders.push(`${file}: ${pattern}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("reaches @thaodangspace\/argos-core/rpc/server only from commands/serve.ts", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(cliSource)) {
      if (file.endsWith(join("commands", "serve.ts"))) continue;
      if (/from\s+["']@thaodangspace\/argos-core\/rpc\/server["']/.test(readFileSync(file, "utf8"))) {
        offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("reaches the hc transport only from commands/serve.ts", () => {
    // The `hc` subpath opens a socket (`node:net`), so the CLI may name it in exactly one place:
    // the process that owns the executor registry (`serve`). `argos run` stays an HTTP client.
    const offenders: string[] = [];
    for (const file of sourceFiles(cliSource)) {
      if (file.endsWith(join("commands", "serve.ts"))) continue;
      if (
        /from\s+["']@thaodangspace\/argos-core\/hc["']/.test(readFileSync(file, "utf8")) ||
        /import\s*\(\s*["']@thaodangspace\/argos-core\/hc["']/.test(readFileSync(file, "utf8"))
      ) {
        offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("reaches the rex adapter only from commands/serve.ts", () => {
    // The `rex` subpath opens the control socket, so it belongs to the registry's owner. `argos rex
    // agents` writes files, not terminals: it restates the definition schema rather than importing
    // the adapter (`commands/rex-agents.ts` says so, and `test/rex-agents.test.ts` pins the parity).
    const offenders: string[] = [];
    for (const file of sourceFiles(cliSource)) {
      if (file.endsWith(join("commands", "serve.ts"))) continue;
      if (
        /from\s+["']@thaodangspace\/argos-core\/rex["']/.test(readFileSync(file, "utf8")) ||
        /import\s*\(\s*["']@thaodangspace\/argos-core\/rex["']/.test(readFileSync(file, "utf8"))
      ) {
        offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("never spawns a process from src/ except the exact v2 daemon launcher", () => {
    const offenders: string[] = [];
    const spawner = join(cliSource, "v2", "spawn.ts");
    for (const file of sourceFiles(cliSource)) {
      if (file === spawner) continue;
      if (/["']node:child_process["']/.test(readFileSync(file, "utf8"))) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  it("keeps src/packs free of core imports except contract types", () => {
    // `src/packs` is the installer, not the adapter: it reads the manifest and writes files. Phase 3
    // adds one `import type … from "@thaodangspace/argos-core/rpc/contracts"`; nothing else from
    // core may appear here, and a value import of the contract is not allowed either.
    const offenders: string[] = [];
    for (const file of sourceFiles(join(cliSource, "packs"))) {
      const text = readFileSync(file, "utf8").replaceAll(
        /import\s+type\s+\{[^}]*\}\s+from\s+["']@thaodangspace\/argos-core\/rpc\/contracts["'];?/g,
        "",
      );
      if (text.includes("@thaodangspace/argos-core")) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  it("keeps the @thaodangspace\/argos-core/rpc barrel free of durable imports", () => {
    for (const name of ["index.ts", "contracts.ts", "client.ts"]) {
      const text = readFileSync(join(coreRpc, name), "utf8");
      expect(text, name).not.toMatch(/from\s+["']\.\.\/durable\//);
    }
    // `summary.ts` is server-side only (not in the barrel), but it may only type-import durable.
    const summary = readFileSync(join(coreRpc, "summary.ts"), "utf8");
    expect(summary).toMatch(/import type \{[^}]*\} from "\.\.\/durable\/mirror\.js"/);
  });

  it("ships an executable entry with a shebang", () => {
    const entry = join(cliRoot, "dist", "index.js");
    const source = readFileSync(join(cliSource, "index.ts"), "utf8");
    expect(source.startsWith("#!/usr/bin/env node")).toBe(true);
    const manifest = JSON.parse(readFileSync(join(cliRoot, "package.json"), "utf8")) as {
      bin?: Record<string, string>;
    };
    expect(manifest.bin?.["argos"]).toBe("dist/index.js");
    if (statSync(entry, { throwIfNoEntry: false }) !== undefined) {
      expect((statSync(entry).mode & 0o111) !== 0).toBe(true);
    }
  });
  it("keeps the v2 development CLI on the narrow named core subpaths and away from the launcher", () => {
    const allowed = new Set([
      "@thaodangspace/argos-core/v2/contracts",
      "@thaodangspace/argos-core/v2/errors",
      "@thaodangspace/argos-core/v2/evaluator",
      "@thaodangspace/argos-core/v2/rpc",
      "@thaodangspace/argos-core/v2/daemon",
    ]);
    const v2Source = join(cliSource, "v2");
    const files = sourceFiles(v2Source);
    const offenders: string[] = [];
    const spawner = join(v2Source, "spawn.ts");
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      const imports = [...text.matchAll(/from\s+["'](@thaodangspace\/argos-core\/[^"']+)["']/g)];
      for (const match of imports) {
        const specifier = match[1] ?? "";
        if (!allowed.has(specifier)) offenders.push(`${file}: ${specifier}`);
      }
      if (/v2\/platform\/helper|v2\/platform\/isolation/.test(text)) offenders.push(`${file}: platform helper`);
      if (file !== spawner && /["']node:child_process["']/.test(text)) {
        offenders.push(`${file}: child_process`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("publishes only the narrow v2 development exports from core", () => {
    const manifest = JSON.parse(
      readFileSync(new URL("../../core/package.json", import.meta.url), "utf8"),
    ) as { exports?: Record<string, unknown> };
    const keys = Object.keys(manifest.exports ?? {})
      .filter((key) => key.startsWith("./v2"))
      .sort();
    expect(keys).toEqual(["./v2/contracts", "./v2/daemon", "./v2/errors", "./v2/evaluator", "./v2/rpc"]);
    expect(keys.some((key) => key.includes("platform") || key.includes("helper"))).toBe(false);
  });

});
