#!/usr/bin/env node
/**
 * Remove built output before a fresh compile so rebuilding over an old `dist/` cannot leave
 * retired source files behind. With no arguments it cleans every v2 workspace; named workspace
 * directories clean only their own `dist/`.
 */

import { existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const argumentsList = process.argv.slice(2);
const targets = argumentsList.length === 0 ? ["core", "cli", "sdk"] : argumentsList;
for (const target of targets) {
  if (!/^[a-z][a-z0-9-]*$/u.test(target)) {
    process.stderr.write(`clean-dist: invalid workspace name ${JSON.stringify(target)}\n`);
    process.exit(1);
  }
  const dist = join(root, "packages", target, "dist");
  if (existsSync(dist)) rmSync(dist, { recursive: true, force: true });
}
