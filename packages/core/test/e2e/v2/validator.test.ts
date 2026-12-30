/**
 * Phase 6 E2E verification: supervised offline validation and artifact creation.
 *
 * Runs only through the separate E2E project after a build:
 *   npx vitest run --config vitest.e2e.config.ts packages/core/test/e2e/v2/validator.test.ts
 *
 * Every test uses temp roots/homes only; no real executor/worker, v1 state, credential or socket
 * leaves the loopback test process. The production helper is launched as a supervised macOS or
 * Linux Node helper process with the sampled workload-tree RSS monitor.
 */

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  V2_LIMITS,
  schemaDigest,
  validateArtifactEnvelope,
} from "../../../src/v2/contracts.js";
import { ArgosV2Error } from "../../../src/v2/errors.js";
import { encodeUtf8, sha256HexBytes, sha256HexText } from "../../../src/v2/json.js";
import { validateWorkflowSource } from "../../../src/v2/evaluator/supervisor.js";
import {
  PINNED_COMPILER_VERSION,
  PINNED_SDK_VERSION,
} from "../../../src/v2/evaluator/compiler.js";
import { decodeHelperResponseFrame, decodeHelperResponseOrThrow } from "../../../src/v2/evaluator/bridge.js";
import { cleanupNativeMonitorCache } from "../../../src/v2/platform/native.js";
import {
  interpretManagedChildResult,
  runIsolatedHelper,
} from "../../../src/v2/platform/supervised.js";
import { spawnManagedChild } from "../../../src/v2/platform/helper.js";

const repoRoot = fileURLToPath(new URL("../../../../..", import.meta.url));
const cliEntry = join(repoRoot, "packages/cli/dist/index.js");
const reviewPath = join(repoRoot, "packages/sdk/examples/review.ts");
const reviewSource = readFileSync(reviewPath, "utf8");

const tempPaths: string[] = [];

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempPaths.push(dir);
  return dir;
}

function snapshotTree(root: string): string[] {
  if (!existsSync(root)) return [];
  const entries: string[] = [];
  const walk = (dir: string, relative: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const rel = relative === "" ? name : `${relative}/${name}`;
      const info = statSync(full);
      entries.push(`${rel}:${info.isDirectory() ? "dir" : "file"}:${info.size}`);
      if (info.isDirectory()) walk(full, rel);
    }
  };
  walk(root, "");
  return entries;
}

async function expectValidationCode(
  source: string,
  acceptedCodes: readonly string[],
): Promise<ArgosV2Error> {
  try {
    await validateWorkflowSource(source);
  } catch (error) {
    expect(error).toBeInstanceOf(ArgosV2Error);
    const v2 = error as ArgosV2Error;
    expect(acceptedCodes, `${v2.code}: ${v2.message}`).toContain(v2.code);
    return v2;
  }
  throw new Error(`expected validation refusal ${acceptedCodes.join("|")}`);
}

const validWorkflowSource = (body: string): string =>
  [
    "import { workflow, z } from '@thaodangspace/argos-sdk';",
    "export default workflow({",
    "  input: z.object({ goal: z.string() }),",
    `  async run(ctx, { goal }) { ${body} },`,
    "});",
    "",
  ].join("\n");

afterEach(() => {
  cleanupNativeMonitorCache();
  for (const path of tempPaths.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("supervised workflow validation and artifact creation", () => {
  it(
    "produces a frozen artifact with source/compiled digests, versions and schema metadata",
    async () => {
      const rawArtifact = await validateWorkflowSource(reviewSource);
      expect(Object.isFrozen(rawArtifact)).toBe(true);
      const artifact = validateArtifactEnvelope(rawArtifact);
      expect(artifact.protocol).toBe(1);
      expect(artifact.version).toBe(1);
      expect(artifact.type).toBe("artifact");
      expect(artifact.source.content).toBe(reviewSource);
      expect(artifact.source.bytes).toBe(encodeUtf8(reviewSource).byteLength);
      expect(artifact.source.sha256).toBe(sha256HexText(reviewSource));
      expect(artifact.compiled.bytes).toBe(encodeUtf8(artifact.compiled.content).byteLength);
      expect(artifact.compiled.sha256).toBe(sha256HexBytes(encodeUtf8(artifact.compiled.content)));
      expect(artifact.compiled.content).toContain('require("@thaodangspace/argos-sdk")');
      expect(artifact.inputSchema).toEqual({ kind: "object", shape: { goal: { kind: "string" } } });
      expect(artifact.inputSchemaDigest).toBe(schemaDigest(artifact.inputSchema));
      expect(artifact.versions).toEqual({
        sdk: PINNED_SDK_VERSION,
        compiler: PINNED_COMPILER_VERSION,
        runtime: process.version,
      });
      expect(Object.isFrozen(rawArtifact)).toBe(true);

      const bomSource = `\uFEFF${reviewSource}`;
      const bomArtifact = await validateWorkflowSource(bomSource);
      expect(bomArtifact.source.content).toBe(bomSource);
      expect(bomArtifact.source.bytes).toBe(encodeUtf8(bomSource).byteLength);
      expect(bomArtifact.source.sha256).toBe(sha256HexBytes(encodeUtf8(bomSource)));
      expect(bomArtifact.inputSchema).toEqual(rawArtifact.inputSchema);

      // The workflow body (including any effects it would perform) is never executed by validation.
      const notExecuted = await validateWorkflowSource(
        validWorkflowSource("throw new Error('run must not execute during validation');"),
      );
      expect(notExecuted.inputSchema).toEqual({ kind: "object", shape: { goal: { kind: "string" } } });

      // Equivalent source with an explicit goal capture and nested parallel callback still validates.
      const captured = await validateWorkflowSource(
        [
          "import { workflow, z } from '@thaodangspace/argos-sdk';",
          "export default workflow({",
          "  input: z.object({ goal: z.string() }),",
          "  async run(ctx, { goal }) {",
          "    const plan = await ctx.agent({ role: 'planner', prompt: goal, output: z.object({ areas: z.array(z.string()).max(12) }) });",
          "    const reviews = await ctx.parallel(plan.areas, async area => {",
          "      return ctx.agent({ role: 'reviewer', prompt: `Review ${area} for: ${goal}`, output: z.object({ blocked: z.boolean(), summary: z.string() }) });",
          "    }, { concurrency: 3 });",
          "    return { reviews };",
          "  },",
          "});",
          "",
        ].join("\n"),
      );
      expect(captured.inputSchema).toEqual({ kind: "object", shape: { goal: { kind: "string" } } });
    },
    120_000,
  );

  it(
    "validates the approved nested fan-out and expression-body returned ctx.agent forms",
    async () => {
      const expressionBody = await validateWorkflowSource(
        [
          "import { workflow, z } from '@thaodangspace/argos-sdk';",
          "export default workflow({",
          "  input: z.object({ items: z.array(z.string()) }),",
          "  async run(ctx, { items }) {",
          "    const results = await ctx.parallel(items, async item => ctx.agent({ role: 'reviewer', prompt: `Review ${item}`, output: z.object({ ok: z.boolean() }) }), { concurrency: 2 });",
          "    return { results };",
          "  },",
          "});",
          "",
        ].join("\n"),
      );
      expect(expressionBody.inputSchema).toEqual({
        kind: "object",
        shape: { items: { kind: "array", item: { kind: "string" }, max: null } },
      });
      const nested = await validateWorkflowSource(
        [
          "import { workflow, z } from '@thaodangspace/argos-sdk';",
          "export default workflow({",
          "  input: z.object({ goal: z.string() }),",
          "  async run(ctx, { goal }) {",
          "    const plan = await ctx.agent({ role: 'planner', prompt: goal, output: z.object({ areas: z.array(z.string()).max(4) }) });",
          "    const rows = await ctx.parallel(plan.areas, async area => {",
          "      const checks = await ctx.parallel(['read', 'write'], async check => {",
          "        return ctx.agent({ role: 'checker', prompt: `Check ${area} ${check} for: ${goal}`, output: z.object({ ok: z.boolean() }) });",
          "      }, { concurrency: 2 });",
          "      return { area, checks };",
          "    }, { concurrency: 2 });",
          "    return { rows };",
          "  },",
          "});",
          "",
        ].join("\n"),
      );
      expect(nested.inputSchema).toEqual({ kind: "object", shape: { goal: { kind: "string" } } });
    },
    120_000,
  );

  it(
    "refuses unawaited async floats, indirect SDK use and mutable/alised captures",
    async () => {
      const base = "import { workflow, z } from '@thaodangspace/argos-sdk';";
      const awaitHelper = [
        base,
        "async function helper() { return 1; }",
        "export default workflow({ input: z.object({}), async run(ctx) { helper(); return { ok: true }; } });",
      ].join("\n");
      await expectValidationCode(awaitHelper, ["floating_promise"]);
      const returnedSyncHelper = [
        base,
        "export default workflow({ input: z.object({}), async run(ctx) {",
        "  function helper() { return ctx.agent({ role: 'w', prompt: 'x', output: z.object({ ok: z.boolean() }) }); }",
        "  helper();",
        "  return { ok: true };",
        "} });",
      ].join("\n");
      await expectValidationCode(returnedSyncHelper, ["floating_promise"]);
      const asyncIife = [
        base,
        "export default workflow({ input: z.object({}), async run(ctx) {",
        "  (async () => { await ctx.agent({ role: 'w', prompt: 'x', output: z.object({ ok: z.boolean() }) }); })();",
        "  return { ok: true };",
        "} });",
      ].join("\n");
      await expectValidationCode(asyncIife, ["floating_promise"]);

      const alias = [
        base,
        "export default workflow({ input: z.object({}), async run(ctx) {",
        "  const c = ctx;",
        "  const result = await c.agent({ role: 'w', prompt: 'x', output: z.object({ ok: z.boolean() }) });",
        "  return { result };",
        "} });",
      ].join("\n");
      await expectValidationCode(alias, ["unsupported_closure"]);
      const destructure = [
        base,
        "export default workflow({ input: z.object({}), async run(ctx) {",
        "  const { agent } = ctx;",
        "  const result = await agent({ role: 'w', prompt: 'x', output: z.object({ ok: z.boolean() }) });",
        "  return { result };",
        "} });",
      ].join("\n");
      await expectValidationCode(destructure, ["unsupported_closure"]);
      const indirect = [
        base,
        "export default workflow({ input: z.object({}), async run(ctx) {",
        "  const call = ctx.agent;",
        "  const result = await call({ role: 'w', prompt: 'x', output: z.object({ ok: z.boolean() }) });",
        "  return { result };",
        "} });",
      ].join("\n");
      await expectValidationCode(indirect, ["unsupported_closure"]);
      const chained = [
        base,
        "export default workflow({ input: z.object({}), async run(ctx) {",
        "  const result = await ctx.agent({ role: 'w', prompt: 'x', output: z.object({ ok: z.boolean() }) }).then(r => r);",
        "  return { result };",
        "} });",
      ].join("\n");
      await expectValidationCode(chained, ["direct_async_api", "unsupported_closure"]);
      const bracket = [
        base,
        "export default workflow({ input: z.object({}), async run(ctx) {",
        "  const result = await ctx['agent']({ role: 'w', prompt: 'x', output: z.object({ ok: z.boolean() }) });",
        "  return { result };",
        "} });",
      ].join("\n");
      await expectValidationCode(bracket, ["unsupported_closure"]);
      const templateFloat = [
        base,
        "export default workflow({ input: z.object({}), async run(ctx) {",
        "  const text = `${ctx.agent({ role: 'w', prompt: 'x', output: z.object({ ok: z.boolean() }) })}`;",
        "  return { text };",
        "} });",
      ].join("\n");
      await expectValidationCode(templateFloat, ["floating_promise"]);

      const mutableObject = [
        base,
        "const meta = { suffix: '!' };",
        "export default workflow({ input: z.object({ items: z.array(z.string()) }), async run(ctx, { items }) {",
        "  const out = await ctx.parallel(items, async item => ctx.agent({ role: 'w', prompt: item + meta.suffix, output: z.object({ ok: z.boolean() }) }), { concurrency: 1 });",
        "  return { out };",
        "} });",
      ].join("\n");
      await expectValidationCode(mutableObject, ["shared_mutation"]);
      const aliasMutation = [
        base,
        "export default workflow({ input: z.object({ items: z.array(z.string()) }), async run(ctx, { items }) {",
        "  const out = await ctx.parallel(items, async item => {",
        "    const copy = items;",
        "    copy.push(item);",
        "    return ctx.agent({ role: 'w', prompt: item, output: z.object({ ok: z.boolean() }) });",
        "  }, { concurrency: 1 });",
        "  return { out };",
        "} });",
      ].join("\n");
      await expectValidationCode(aliasMutation, ["shared_mutation"]);
      const destructuredMutation = [
        base,
        "export default workflow({ input: z.object({ items: z.array(z.string()) }), async run(ctx, input) {",
        "  const out = await ctx.parallel(input.items, async item => {",
        "    const { items: alias } = input;",
        "    alias.push(item);",
        "    return ctx.agent({ role: 'w', prompt: item, output: z.object({ ok: z.boolean() }) });",
        "  }, { concurrency: 1 });",
        "  return { out };",
        "} });",
      ].join("\n");
      await expectValidationCode(destructuredMutation, ["shared_mutation"]);
      const templateMutation = [
        base,
        "export default workflow({ input: z.object({ items: z.array(z.string()) }), async run(ctx, { items }) {",
        "  const out = await ctx.parallel(items, async item => ctx.agent({ role: 'w', prompt: `${items.push(item)}`, output: z.object({ ok: z.boolean() }) }), { concurrency: 1 });",
        "  return { out };",
        "} });",
      ].join("\n");
      await expectValidationCode(templateMutation, ["shared_mutation"]);
      const nestedPropertyMutation = [
        base,
        "export default workflow({ input: z.object({ items: z.array(z.string()) }), async run(ctx, { items }) {",
        "  const out = await ctx.parallel(items, async item => {",
        "    items[0] = item;",
        "    return ctx.agent({ role: 'w', prompt: item, output: z.object({ ok: z.boolean() }) });",
        "  }, { concurrency: 1 });",
        "  return { out };",
        "} });",
      ].join("\n");
      await expectValidationCode(nestedPropertyMutation, ["shared_mutation"]);
    },
    120_000,
  );

  it(
    "refuses hostile source policy, malformed modules, effects and oversized input before any effect",
    async () => {
      const sentinelDir = makeTemp("argos-v2-e2e-sentinel-");
      const sentinelPath = join(sentinelDir, "secret.txt");
      const writePath = join(sentinelDir, "host-write.txt");
      const token = `synthetic-token-${randomUUID()}`;
      writeFileSync(sentinelPath, `${token}\n`, { mode: 0o600 });
      const previousToken = process.env["ARGOS_V2_SYNTHETIC_TOKEN"];
      process.env["ARGOS_V2_SYNTHETIC_TOKEN"] = token;
      let tcpConnections = 0;
      const server = createServer((socket) => {
        tcpConnections += 1;
        socket.destroy();
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("sentinel did not bind");
      try {
        const base = "import { workflow, z } from '@thaodangspace/argos-sdk';";

        const nonSdk = await expectValidationCode(
          "import * as fs from 'node:fs';\n" + validWorkflowSource("return { fs: typeof fs.readFileSync };"),
          ["non_sdk_import"],
        );
        const nonSdkDiagnostics =
          (nonSdk.details as { diagnostics?: string[] } | undefined)?.diagnostics?.join("\n") ?? "";
        expect(nonSdkDiagnostics).toMatch(/non_sdk_import at \d+:\d+/u);
        expect(JSON.stringify(nonSdk)).not.toContain("node:fs");

        await expectValidationCode(
          [
            base,
            "import { secret } from './helper';",
            "export default workflow({ input: z.object({}), async run() { return { secret }; } });",
          ].join("\n"),
          ["non_sdk_import"],
        );
        await expectValidationCode(
          [
            base,
            "export default workflow({ input: z.object({}), async run(ctx) {",
            "  const now = Date.now();",
            "  return { now };",
            "} });",
          ].join("\n"),
          ["direct_async_api"],
        );
        await expectValidationCode(
          [
            base,
            "export default workflow({ input: z.object({}), async run(ctx) {",
            "  return { value: Math.random() };",
            "} });",
          ].join("\n"),
          ["direct_async_api"],
        );
        const envAttempt = await expectValidationCode(
          validWorkflowSource("return { token: process.env.ARGOS_V2_SYNTHETIC_TOKEN };"),
          ["direct_async_api"],
        );
        expect(envAttempt.message).not.toContain(token);

        const socketAttempt = await expectValidationCode(
          validWorkflowSource("return { r: fetch('http://127.0.0.1:" + String(address.port) + "/') };"),
          ["direct_async_api"],
        );
        expect(socketAttempt.message).not.toContain(token);
        expect(tcpConnections).toBe(0);

        await expectValidationCode(
          "import { spawnSync } from 'node:child_process';\n" + validWorkflowSource("return { ok: true };"),
          ["non_sdk_import"],
        );
        await expectValidationCode(
          validWorkflowSource("return { p: typeof require };"),
          ["direct_async_api"],
        );

        const malformed = await expectValidationCode(
          "import { workflow, z } from '@thaodangspace/argos-sdk';\nexport default workflow({ input: z.object({\n",
          ["compilation_failed"],
        );
        const diagnostics = (malformed.details as { diagnostics?: string[] } | undefined)?.diagnostics ?? [];
        expect(diagnostics.join("\n")).toContain("error TS");

        await expectValidationCode(
          [
            base,
            "export default workflow({",
            "  input: { kind: 'string', hooks: {} } as any,",
            "  async run() { return {}; }",
            "});",
          ].join("\n"),
          ["unsupported_schema_feature", "invalid_schema"],
        );
        await expectValidationCode(
          [
            base,
            "const extra = 1;",
            "export default workflow({ input: z.object({}), async run() { return { extra }; } });",
            "export { extra };",
          ].join("\n"),
          ["workflow_error"],
        );
        await expectValidationCode(
          "import { z } from '@thaodangspace/argos-sdk';\nexport const x = z.object({});\n",
          ["workflow_error"],
        );
        await expectValidationCode(
          validWorkflowSource("ctx.agent({ role: 'planner', prompt: 'x', output: z.object({ ok: z.boolean() }) }); return { ok: true };"),
          ["floating_promise"],
        );
        await expectValidationCode(
          [
            base,
            "export default workflow({ input: z.object({ items: z.array(z.string()) }), async run(ctx, { items }) {",
            "  let total = 0;",
            "  const results = await ctx.parallel(items, async item => { total += 1; return ctx.agent({ role: 'w', prompt: item, output: z.object({ ok: z.boolean() }) }); }, { concurrency: 2 });",
            "  return { total, results };",
            "} });",
          ].join("\n"),
          ["shared_mutation"],
        );
        await expectValidationCode(
          [
            base,
            "export default workflow({ input: z.object({ items: z.array(z.string()) }), async run(ctx, { items }) {",
            "  const makePrompt = (item: string) => item + '!';",
            "  const results = await ctx.parallel(items, async item => ctx.agent({ role: 'w', prompt: makePrompt(item), output: z.object({ ok: z.boolean() }) }), { concurrency: 2 });",
            "  return { results };",
            "} });",
          ].join("\n"),
          ["unsupported_closure"],
        );
        await expectValidationCode(
          [
            base,
            "export default workflow({ input: z.object({}), async run(ctx) {",
            "  const value = await Promise.race([ctx.agent({ role: 'a', prompt: 'a', output: z.object({ ok: z.boolean() }) })]);",
            "  return { value };",
            "} });",
          ].join("\n"),
          ["native_race"],
        );
        await expectValidationCode(
          "import { workflow, z } from '@thaodangspace/argos-sdk';\nlet n = 0; while (true) { n += 1; }\nexport default workflow({ input: z.object({}), async run() { return { n }; } });\n",
          ["evaluation_timeout", "evaluation_cpu_limit"],
        );
        await expectValidationCode(
          [
            base,
            "const proc = ({} as any).constructor.constructor('return process')();",
            "export default workflow({ input: z.object({}), async run() { return { proc }; } });",
          ].join("\n"),
          ["workflow_error"],
        );
        const bigSource = "a".repeat(V2_LIMITS.maxSourceBytes + 1);
        await expectValidationCode(bigSource, ["source_too_large"]);

        const started = Date.now();
        await expectValidationCode(
          [
            base,
            "const chunks: number[][] = [];",
            "let i = 0; while (true) { chunks.push(new Array<number>(100000).fill(i)); i += 1; }",
            "export default workflow({ input: z.object({}), async run() { return { i }; } });",
          ].join("\n"),
          ["helper_exited", "memory_limit_exceeded", "evaluation_timeout", "evaluation_cpu_limit"],
        );
        expect(Date.now() - started).toBeLessThan(10_000);

        // Healthy control immediately afterwards.
        const control = await validateWorkflowSource(reviewSource);
        expect(control.inputSchemaDigest).toBe(
          schemaDigest({ kind: "object", shape: { goal: { kind: "string" } } }),
        );

        // No synthetic sentinel was read, changed or written; its token never appeared in output.
        expect(readFileSync(sentinelPath, "utf8")).toBe(`${token}\n`);
        expect(existsSync(writePath)).toBe(false);
        expect(tcpConnections).toBe(0);
        expect(JSON.stringify(nonSdk)).not.toContain(token);
      } finally {
        if (previousToken === undefined) delete process.env["ARGOS_V2_SYNTHETIC_TOKEN"];
        else process.env["ARGOS_V2_SYNTHETIC_TOKEN"] = previousToken;
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
    120_000,
  );

  it(
    "never exposes source fragments, literals, identifiers, thrown values or raw compiler text",
    async () => {
      const base = "import { workflow, z } from '@thaodangspace/argos-sdk';";
      const sentinelId = `SENTINEL_IDENT_${randomUUID().replaceAll("-", "")}`;
      const sentinelLiteral = `SENTINEL_LITERAL_${randomUUID().replaceAll("-", "")}`;
      const compileFailure = [
        base,
        `const ${sentinelId}: number = '${sentinelLiteral}';`,
        "export default workflow({ input: z.object({}), async run(ctx) { return { ok: true }; } });",
      ].join("\n");
      const compileError = await expectValidationCode(compileFailure, ["compilation_failed"]);
      expect(JSON.stringify(compileError)).not.toContain(sentinelId);
      expect(JSON.stringify(compileError)).not.toContain(sentinelLiteral);
      const compileDiagnostics = (compileError.details as { diagnostics?: string[] } | undefined)?.diagnostics ?? [];
      expect(compileDiagnostics.join("\n")).toMatch(/error TS\d+ at \d+:\d+/u);

      const specifierSentinel = `./SENTINEL_SPECIFIER_${randomUUID().replaceAll("-", "")}`;
      const importFailure = [
        `import * as sentinel from '${specifierSentinel}';`,
        "export default workflow({ input: z.object({}), async run(ctx) { return { ok: true }; } });",
      ].join("\n");
      const importError = await expectValidationCode(importFailure, ["non_sdk_import"]);
      expect(JSON.stringify(importError)).not.toContain(specifierSentinel);
      const importDiagnostics = (importError.details as { diagnostics?: string[] } | undefined)?.diagnostics ?? [];
      expect(importDiagnostics.join("\n")).toMatch(/non_sdk_import at \d+:\d+/u);

      const captureSentinel = `SENTINEL_CAPTURE_${randomUUID().replaceAll("-", "")}`;
      const captureFailure = [
        base,
        "export default workflow({ input: z.object({ items: z.array(z.string()) }), async run(ctx, { items }) {",
        `  let ${captureSentinel} = 0;`,
        "  const out = await ctx.parallel(items, async item => {",
        `    ${captureSentinel} += 1;`,
        "    return ctx.agent({ role: 'w', prompt: item, output: z.object({ ok: z.boolean() }) });",
        "  }, { concurrency: 1 });",
        "  return { out };",
        "} });",
      ].join("\n");
      const captureError = await expectValidationCode(captureFailure, ["shared_mutation"]);
      expect(JSON.stringify(captureError)).not.toContain(captureSentinel);

      const thrownSentinel = `SENTINEL_THROW_${randomUUID().replaceAll("-", "")}`;
      const thrownSource = [
        base,
        `throw new Error('${thrownSentinel}');`,
        "export default workflow({ input: z.object({}), async run(ctx) { return { ok: true }; } });",
      ].join("\n");
      const thrownError = await expectValidationCode(thrownSource, ["workflow_error"]);
      expect(JSON.stringify(thrownError)).not.toContain(thrownSentinel);

      const spoofSentinel = `SENTINEL_SPOOF_${randomUUID().replaceAll("-", "")}`;
      const spoofSource = [
        base,
        `throw { helperCode: 'invalid_schema', message: '${spoofSentinel}' };`,
        "export default workflow({ input: z.object({}), async run(ctx) { return { ok: true }; } });",
      ].join("\n");
      const spoofError = await expectValidationCode(spoofSource, ["workflow_error"]);
      expect(JSON.stringify(spoofError)).not.toContain(spoofSentinel);
    },
    120_000,
  );

  it(
    "rejects an oversized helper frame at the production helper boundary without reading its payload",
    async () => {
      const header = new Uint8Array(4);
      new DataView(header.buffer).setUint32(0, V2_LIMITS.maxFrameBytes + 1, false);
      const execution = await runIsolatedHelper({ mode: "schema", requestFrame: header });
      const reply = decodeHelperResponseFrame(execution.stdout, {
        channelId: "0".repeat(32),
        mode: "schema",
      });
      expect(reply.ok).toBe(false);
      if (reply.ok) throw new Error("expected frame refusal");
      expect(reply.channelId).toBeNull();
      expect(reply.error.code).toBe("frame_too_large");

      const zeroHeader = new Uint8Array(4);
      const zeroExecution = await runIsolatedHelper({ mode: "schema", requestFrame: zeroHeader });
      const zeroReply = decodeHelperResponseFrame(zeroExecution.stdout, {
        channelId: "0".repeat(32),
        mode: "schema",
      });
      expect(zeroReply.ok).toBe(false);
      if (zeroReply.ok) throw new Error("expected frame refusal");
      expect(zeroReply.error.code).toBe("invalid_frame");

      try {
        decodeHelperResponseOrThrow(execution.stdout, {
          channelId: "0".repeat(32),
          mode: "schema",
        });
      } catch (error) {
        expect(error).toBeInstanceOf(ArgosV2Error);
        expect((error as ArgosV2Error).code).toBe("frame_too_large");
      }

      const invalidPayload = Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x7d]);
      const invalidRequest = new Uint8Array(4 + invalidPayload.length);
      new DataView(invalidRequest.buffer).setUint32(0, invalidPayload.length, false);
      invalidRequest.set(invalidPayload, 4);
      const invalidExecution = await runIsolatedHelper({ mode: "schema", requestFrame: invalidRequest });
      const invalidReply = decodeHelperResponseFrame(invalidExecution.stdout, {
        channelId: "0".repeat(32),
        mode: "schema",
      });
      expect(invalidReply.ok).toBe(false);
      if (invalidReply.ok) throw new Error("expected invalid UTF-8 refusal");
      expect(invalidReply.error.code).toBe("invalid_frame");

      const bomPayload = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("{}", "utf8")]);
      const bomRequest = new Uint8Array(4 + bomPayload.length);
      new DataView(bomRequest.buffer).setUint32(0, bomPayload.length, false);
      bomRequest.set(bomPayload, 4);
      const bomExecution = await runIsolatedHelper({ mode: "schema", requestFrame: bomRequest });
      const bomReply = decodeHelperResponseFrame(bomExecution.stdout, {
        channelId: "0".repeat(32),
        mode: "schema",
      });
      expect(bomReply.ok).toBe(false);
      if (bomReply.ok) throw new Error("expected BOM frame refusal");
      expect(bomReply.error.code).toBe("invalid_frame");
    },
    60_000,
  );

  it(
    "propagates a child exit or signal after a valid-looking frame and never accepts it",
    async () => {
      const fakeAddon = {
        sampleProcessTree: () => ({
          ok: true as const,
          rssBytes: 1024,
          cpuMs: 1,
          processCount: 1,
        }),
      };
      const frameBytes = Buffer.from([0x00, 0x00, 0x00, 0x02, 0x7b, 0x7d]);
      const runChild = (script: string) =>
        spawnManagedChild({
          command: process.execPath,
          args: ["-e", script],
          env: { PATH: process.env["PATH"] ?? "" },
          requestFrame: new Uint8Array([0x00, 0x00, 0x00, 0x02, 0x7b, 0x7d]),
          requestFd: 0,
          timeoutMs: 5_000,
          monitor: {
            addon: fakeAddon,
            memoryLimitBytes: 256 * 1024 * 1024,
            sampleIntervalMs: 20,
            cpuLimitMs: null,
          },
        });
      const writeFrame = "process.stdout.write(Buffer.from([0,0,0,2,123,125]));";
      const clean = await runChild(`${writeFrame} process.exit(0);`);
      expect(clean.exitCode).toBe(0);
      expect(clean.signal).toBeNull();
      expect(Buffer.from(interpretManagedChildResult("schema", clean).stdout)).toEqual(frameBytes);

      const failed = await runChild(`${writeFrame} process.exit(7);`);
      expect(failed.exitCode).toBe(7);
      expect(failed.stdout.length).toBe(frameBytes.length);
      try {
        interpretManagedChildResult("schema", failed);
        throw new Error("expected non-zero exit refusal");
      } catch (error) {
        expect(error).toBeInstanceOf(ArgosV2Error);
        expect((error as ArgosV2Error).code).toBe("helper_exited");
      }

      const signaled = await runChild(`${writeFrame} process.kill(process.pid, 'SIGKILL');`);
      expect(signaled.signal).toBe("SIGKILL");
      expect(signaled.stdout.length).toBe(frameBytes.length);
      try {
        interpretManagedChildResult("schema", signaled);
        throw new Error("expected signal refusal");
      } catch (error) {
        expect(error).toBeInstanceOf(ArgosV2Error);
        expect((error as ArgosV2Error).code).toBe("helper_exited");
      }
    },
    60_000,
  );
});

describe("v2 development CLI validate", () => {
  it(
    "validates the review example identically from file and stdin with unchanged temp homes",
    () => {
      expect(existsSync(cliEntry), "run npm test/build before the E2E validator suite").toBe(true);
      const root = makeTemp("argos-v2-cli-home-");
      const home = join(root, "home");
      const v2Home = join(root, "v2home");
      const tmpRoot = join(root, "tmp");
      mkdirSync(home, { mode: 0o700 });
      mkdirSync(v2Home, { mode: 0o700 });
      mkdirSync(tmpRoot, { mode: 0o700 });
      const env: NodeJS.ProcessEnv = {
        PATH: process.env["PATH"] ?? "/usr/bin:/bin",
        HOME: home,
        ARGOS_HOME: home,
        ARGOS_V2_HOME: v2Home,
        TMPDIR: tmpRoot,
        LANG: "C",
        LC_ALL: "C",
        TZ: "UTC",
      };
      const beforeReview = readFileSync(reviewPath, "utf8");
      const runFile = spawnSync(process.execPath, [cliEntry, "validate", reviewPath, "--json"], {
        cwd: repoRoot,
        env,
        encoding: "utf8",
        timeout: 60_000,
      });
      expect(runFile.status, runFile.stderr).toBe(0);
      expect(runFile.stderr).toBe("");
      const fileReport = JSON.parse(runFile.stdout) as Record<string, unknown>;
      expect(fileReport["valid"]).toBe(true);
      expect(fileReport["source"]).toEqual({
        bytes: encodeUtf8(reviewSource).byteLength,
        sha256: sha256HexText(reviewSource),
      });
      expect(fileReport["versions"]).toEqual({
        sdk: PINNED_SDK_VERSION,
        compiler: PINNED_COMPILER_VERSION,
        runtime: process.version,
      });
      expect(fileReport["inputSchema"]).toEqual({
        kind: "object",
        shape: { goal: { kind: "string" } },
      });

      const runStdin = spawnSync(process.execPath, [cliEntry, "validate", "-", "--json"], {
        cwd: repoRoot,
        env,
        input: reviewSource,
        encoding: "utf8",
        timeout: 60_000,
      });
      expect(runStdin.status, runStdin.stderr).toBe(0);
      expect(runStdin.stderr).toBe("");
      const stdinReport = JSON.parse(runStdin.stdout) as Record<string, unknown>;
      expect(stdinReport).toEqual(fileReport);
      expect(JSON.stringify(fileReport)).not.toContain("run(ctx");
      expect(readFileSync(reviewPath, "utf8")).toBe(beforeReview);

      // Temp homes and the per-run temp root remain empty; no repository/v2 state was written.
      expect(snapshotTree(home)).toEqual([]);
      expect(snapshotTree(v2Home)).toEqual([]);
      expect(snapshotTree(tmpRoot)).toEqual([]);

      const invalid = join(root, "invalid.ts");
      writeFileSync(invalid, "import * as fs from 'node:fs';\n", { mode: 0o600 });
      const runInvalid = spawnSync(process.execPath, [cliEntry, "validate", invalid, "--json"], {
        cwd: repoRoot,
        env,
        encoding: "utf8",
        timeout: 60_000,
      });
      expect(runInvalid.status).toBe(2);
      const invalidReport = JSON.parse(runInvalid.stdout) as Record<string, unknown>;
      expect(invalidReport["valid"]).toBe(false);
      expect(invalidReport["code"]).toBe("non_sdk_import");
      expect(JSON.stringify(invalidReport)).not.toContain("node:fs");
      expect(invalidReport["errors"]).toEqual([
        {
          code: "non_sdk_import",
          message: expect.stringMatching(/non-SDK module import is not allowed \(\d+:\d+\)/u) as unknown as string,
          diagnostics: [expect.stringMatching(/non_sdk_import at \d+:\d+/u) as unknown as string],
        },
      ]);

      const bomSource = `\uFEFF${reviewSource}`;
      const bomBytes = Buffer.from(bomSource, "utf8");
      const bomPath = join(root, "bom.ts");
      writeFileSync(bomPath, bomBytes, { mode: 0o600 });
      const runBomFile = spawnSync(process.execPath, [cliEntry, "validate", bomPath, "--json"], {
        cwd: repoRoot,
        env,
        encoding: "utf8",
        timeout: 60_000,
      });
      expect(runBomFile.status, runBomFile.stderr).toBe(0);
      const bomFileReport = JSON.parse(runBomFile.stdout) as Record<string, unknown>;
      expect(bomFileReport["source"]).toEqual({
        bytes: bomBytes.length,
        sha256: sha256HexBytes(bomBytes),
      });
      const runBomStdin = spawnSync(process.execPath, [cliEntry, "validate", "-", "--json"], {
        cwd: repoRoot,
        env,
        input: bomBytes,
        timeout: 60_000,
      });
      expect(runBomStdin.status, runBomStdin.stderr?.toString() ?? "").toBe(0);
      expect(JSON.parse(runBomStdin.stdout?.toString() ?? "")).toEqual(bomFileReport);

      const malformedBytes = Buffer.from([0x7b, 0xff, 0x7d]);
      const malformedPath = join(root, "malformed.ts");
      writeFileSync(malformedPath, malformedBytes, { mode: 0o600 });
      const runMalformedFile = spawnSync(process.execPath, [cliEntry, "validate", malformedPath, "--json"], {
        cwd: repoRoot,
        env,
        encoding: "utf8",
        timeout: 60_000,
      });
      expect(runMalformedFile.status).toBe(2);
      expect((JSON.parse(runMalformedFile.stdout) as Record<string, unknown>)["code"]).toBe("invalid_request");
      const runMalformedStdin = spawnSync(process.execPath, [cliEntry, "validate", "-", "--json"], {
        cwd: repoRoot,
        env,
        input: malformedBytes,
        timeout: 60_000,
      });
      expect(runMalformedStdin.status).toBe(2);
      expect(JSON.parse(runMalformedStdin.stdout?.toString() ?? "").code).toBe("invalid_request");

      const runOversize = spawnSync(process.execPath, [cliEntry, "validate", "-", "--json"], {
        cwd: repoRoot,
        env,
        input: "x".repeat(V2_LIMITS.maxSourceBytes + 1),
        encoding: "utf8",
        timeout: 60_000,
      });
      expect(runOversize.status).toBe(2);
      const oversizeReport = JSON.parse(runOversize.stdout) as Record<string, unknown>;
      expect(oversizeReport["code"]).toBe("source_too_large");
      expect(snapshotTree(home)).toEqual([]);
      expect(snapshotTree(v2Home)).toEqual([]);
      expect(snapshotTree(tmpRoot)).toEqual([]);
    },
    120_000,
  );
});
