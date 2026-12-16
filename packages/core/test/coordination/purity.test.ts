import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const coordinationDir = fileURLToPath(new URL("../../src/coordination", import.meta.url));

function importSpecifiers(text: string): string[] {
  const specifiers: string[] = [];
  for (const match of text.matchAll(/(?:from\s+|import\s*\(\s*)["']([^"']+)["']/g)) {
    const specifier = match[1];
    if (specifier !== undefined) specifiers.push(specifier);
  }
  return specifiers;
}

describe("coordination purity (Phase 1)", () => {
  const files = readdirSync(coordinationDir)
    .filter((entry) => entry.endsWith(".ts"))
    .sort();
  const sources = files.map((file) => ({
    file,
    text: readFileSync(join(coordinationDir, file), "utf8"),
  }));

  it("contains exactly the four Phase 1 modules", () => {
    expect(files).toEqual(["evaluate.ts", "evidence.ts", "model.ts", "policy.ts"]);
  });

  it("imports no I/O, clock, database, network, executor or runtime module", () => {
    const allowed = [
      /^zod$/,
      /^\.\.\/errors\.js$/,
      /^\.\.\/playbook\/hash\.js$/,
      /^\.\/[a-z-]+\.js$/,
    ];
    const offenders: string[] = [];
    for (const source of sources) {
      for (const specifier of importSpecifiers(source.text)) {
        if (!allowed.some((pattern) => pattern.test(specifier))) {
          offenders.push(`${source.file}: ${specifier}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("never reads a clock, network, filesystem, process or database", () => {
    const forbidden = [
      /\bDate\.now\b/,
      /\bnew Date\b/,
      /\bMath\.random\b/,
      /\bperformance\.now\b/,
      /\bsetTimeout\b/,
      /\bsetInterval\b/,
      /\bfetch\s*\(/,
      /\bprocess\./,
      /\brequire\s*\(/,
      /\bnode:/,
      /\bchild_process\b/,
      /\bnode:sqlite\b/,
      /\bexecFile\b/,
      /\bspawn\s*\(/,
    ];
    const offenders: string[] = [];
    for (const source of sources) {
      for (const pattern of forbidden) {
        if (pattern.test(source.text)) offenders.push(`${source.file}: ${String(pattern)}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
