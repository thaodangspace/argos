/**
 * The `rex` layer's structural promises (FR4, NFR Maintainability, plan Phase 1 verification 3).
 *
 * Four claims are easier to test than to review:
 *
 * 1. `src/rex/client.ts` is the **only** file under `src/rex` that imports a transport primitive
 *    (`node:http`, `node:https`, `node:tls`), and nothing under `src/rex` imports `node:net` at
 *    all — `test/hc/isolation.test.ts` reserves `node:net` repo-wide for the hc client, and the
 *    socket an HTTP upgrade hands back is the same one `net.connect` would have made.
 * 2. The adapter never spawns a process (`node:child_process`): Rex is a terminal host reached over
 *    a socket, not a CLI whose output Argos parses.
 * 3. The two existing adapters stay independent of this one: `src/rex` never imports `src/paseo` or
 *    `src/hc` at runtime, and it reaches the durable host's port and the playbook IR as **types
 *    only** — the whole allowance. A runtime import of `durable`, `playbook`, `engine`, `git`, or
 *    `rpc` would make the adapter depend on Argos' control path, which is what the port prevents.
 * 4. The layer is a subpath, not part of the package root, so importing
 *    `@thaodangspace/argos-core` can never pull a socket in.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("../../src", import.meta.url));
const CORE_ROOT = fileURLToPath(new URL("../..", import.meta.url));

/** The only type-only imports `src/rex` may make outside the adapter itself. */
const ALLOWED_TYPE_IMPORTS: readonly string[] = [
  "../durable/context.js",
  "../playbook/ir.js",
];

/** Modules `src/rex` may load at runtime outside itself (`node:*` and `zod` are allowed too). */
const ALLOWED_RUNTIME_IMPORTS: readonly string[] = ["../errors.js"];

function sourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) files.push(...sourceFiles(path));
    else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts")) files.push(path);
  }
  return files;
}

/**
 * Every `from "…"`, `import("…")`, and bare `import "…"` specifier in a source file. The
 * side-effect form matters: `import "../paseo/client.js";` loads a module without naming a
 * binding, so a scanner that only reads `from` clauses would let a runtime dependency through.
 */
function importSpecifiers(text: string): string[] {
  const specifiers: string[] = [];
  for (const match of text.matchAll(
    /(?:from\s+|import\s*\(\s*|^[ \t]*import\s+)["']([^"']+)["']/gm,
  )) {
    const specifier = match[1];
    if (specifier !== undefined) specifiers.push(specifier);
  }
  return specifiers;
}

/** Every `import type … from "x"` / `export type … from "x"` specifier (erased by the compiler). */
function typeOnlySpecifiers(text: string): string[] {
  const specifiers: string[] = [];
  const statements = text.matchAll(
    /^[ \t]*(?:import|export)\s+type\s+[\s\S]*?\bfrom\s+["']([^"']+)["']/gm,
  );
  for (const match of statements) {
    const specifier = match[1];
    if (specifier !== undefined) specifiers.push(specifier);
  }
  return specifiers;
}

/** Every specifier the module actually loads at runtime (`import type` statements removed). */
function runtimeSpecifiers(text: string): string[] {
  const withoutTypes = text.replace(
    /^[ \t]*(?:import|export)\s+type\s+[\s\S]*?\bfrom\s+["'][^"']+["'];?/gm,
    "",
  );
  return importSpecifiers(withoutTypes);
}

function rexFiles(): string[] {
  return sourceFiles(join(SRC, "rex"));
}

describe("rex isolation (FR4)", () => {
  it("imports node:http/node:https/node:tls only from src/rex/client.ts", () => {
    const offenders: string[] = [];
    const transports = /^node:(?:http|https|tls|net|dgram)$/;
    for (const file of rexFiles()) {
      if (file === join(SRC, "rex", "client.ts")) continue;
      if (importSpecifiers(readFileSync(file, "utf8")).some((name) => transports.test(name))) {
        offenders.push(file.slice(SRC.length));
      }
    }
    expect(offenders).toEqual([]);
  });

  it("never imports node:net anywhere under src/rex (the hc client owns that primitive)", () => {
    const offenders: string[] = [];
    for (const file of rexFiles()) {
      if (importSpecifiers(readFileSync(file, "utf8")).some((name) => /^node:net$/.test(name))) {
        offenders.push(file.slice(SRC.length));
      }
    }
    expect(offenders).toEqual([]);
    // And the client really does own the upgrade over the HTTP client's socket.
    const client = readFileSync(join(SRC, "rex", "client.ts"), "utf8");
    expect(client).toContain('from "node:http"');
  });

  it("never imports node:child_process anywhere under src/rex", () => {
    const offenders: string[] = [];
    for (const file of rexFiles()) {
      if (
        importSpecifiers(readFileSync(file, "utf8")).some((name) =>
          /^node:child_process$/.test(name),
        )
      ) {
        offenders.push(file.slice(SRC.length));
      }
    }
    expect(offenders).toEqual([]);
  });

  it("reaches the host and the IR as types only, and nothing else outside src/rex", () => {
    const forbiddenRuntime: readonly RegExp[] = [
      /^\.\.\/durable\//,
      /^\.\.\/playbook\//,
      /^\.\.\/engine\//,
      /^\.\.\/git\//,
      /^\.\.\/rpc\//,
      /^\.\.\/paseo\//,
      /^\.\.\/hc\//,
      /^@getpaseo\//,
      /^@earendil-works\//,
      /^node:sqlite$/,
      /^node:child_process$/,
      /^node:fs$/,
    ];
    /** Layers a type-only import may name: the port it implements and the IR it reads. */
    const typedLayers: readonly RegExp[] = [
      /^\.\.\/durable\//,
      /^\.\.\/playbook\//,
      /^\.\.\/engine\//,
      /^\.\.\/git\//,
      /^\.\.\/rpc\//,
      /^\.\.\/paseo\//,
      /^\.\.\/hc\//,
    ];
    const runtimeOffenders: string[] = [];
    const typeOffenders: string[] = [];
    const unexpectedRuntime: string[] = [];
    for (const file of rexFiles()) {
      const text = readFileSync(file, "utf8");
      for (const specifier of runtimeSpecifiers(text)) {
        if (forbiddenRuntime.some((pattern) => pattern.test(specifier))) {
          runtimeOffenders.push(`${file.slice(SRC.length)}: ${specifier}`);
        }
        const allowed =
          specifier.startsWith("./") ||
          specifier.startsWith("../executor/") ||
          specifier.startsWith("node:") ||
          specifier === "zod" ||
          ALLOWED_RUNTIME_IMPORTS.includes(specifier);
        if (!allowed) unexpectedRuntime.push(`${file.slice(SRC.length)}: ${specifier}`);
      }
      for (const specifier of typeOnlySpecifiers(text)) {
        if (
          typedLayers.some((pattern) => pattern.test(specifier)) &&
          !ALLOWED_TYPE_IMPORTS.includes(specifier)
        ) {
          typeOffenders.push(`${file.slice(SRC.length)}: ${specifier}`);
        }
      }
    }
    expect(runtimeOffenders).toEqual([]);
    expect(typeOffenders).toEqual([]);
    expect(unexpectedRuntime).toEqual([]);
  });

  it("keeps the transport's own module list small and explicit", () => {
    // The client's runtime surface is four Node built-ins plus its own port module.
    const client = readFileSync(join(SRC, "rex", "client.ts"), "utf8");
    const nodeModules = runtimeSpecifiers(client).filter((name) => name.startsWith("node:"));
    expect([...new Set(nodeModules)].sort()).toEqual([
      "node:crypto",
      "node:http",
      "node:https",
      "node:os",
      "node:path",
    ]);
    // `node:stream` is a type-only import; the rest are the upgrade and its identifiers.
    expect(importSpecifiers(client)).toContain("node:stream");
    expect(client).toContain('from "node:stream"');
    expect(client).toMatch(/import type \{[^}]*\} from "node:stream"/);
  });

  it("stays off the package root and is published as its own subpath", () => {
    const rootIndex = readFileSync(join(SRC, "index.ts"), "utf8");
    expect(rootIndex).not.toMatch(/\.\/rex\/|rex\/index/);
    expect(rootIndex).not.toContain("node:http");
    const manifest = JSON.parse(readFileSync(join(CORE_ROOT, "package.json"), "utf8")) as {
      exports?: Record<string, { types?: string; import?: string }>;
      files?: readonly string[];
    };
    expect(manifest.exports?.["./rex"]).toEqual({
      types: "./dist/rex/index.d.ts",
      import: "./dist/rex/index.js",
    });
    expect(manifest.files).toContain("dist");
  });

  it("exports only the transport phase's surface from the subpath", () => {
    // Phases 2 and 6 add catalogue/agent-step/fake; until they land, the namespace is port+client.
    const index = readFileSync(join(SRC, "rex", "index.ts"), "utf8");
    const reexports = [...index.matchAll(/^export \* from "([^"]+)";$/gm)].map((match) => match[1]);
    expect(reexports).toEqual(["./port.js", "./client.js"]);
  });
});
