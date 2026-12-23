/**
 * Offline v2 development CLI tests: bounded file/stdin source readers and precise JSON
 * diagnostics/exit codes. Real isolated helper launches are covered by the E2E validator suite;
 * here the validator dependency is a plain function so the CLI contract stays process-free.
 */

import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

import { afterEach, describe, expect, it } from "vitest";

import type { ArtifactEnvelope } from "@thaodangspace/argos-core/v2/contracts";
import { ArgosV2Error } from "@thaodangspace/argos-core/v2/errors";
import { readWorkflowSource } from "../../src/v2/source.js";
import {
  V2_EXIT_OK,
  V2_EXIT_USAGE_OR_VALIDATION,
  runValidateCommand,
  type V2CliIo,
} from "../../src/v2/validate.js";
import { runV2Cli } from "../../src/v2/index.js";

const tempDirs: string[] = [];

function makeTemp(): string {
  const dir = mkdtempSync(join(tmpdir(), "argos-v2-cli-"));
  tempDirs.push(dir);
  return dir;
}

function captureIo(): { io: V2CliIo; stdout: string; stderr: string } {
  const state = { stdout: "", stderr: "" };
  return {
    io: {
      stdout: (text) => {
        state.stdout += text;
      },
      stderr: (text) => {
        state.stderr += text;
      },
    },
    get stdout() {
      return state.stdout;
    },
    get stderr() {
      return state.stderr;
    },
  };
}

function fakeArtifact(source: string): ArtifactEnvelope {
  const compiled = '"use strict";\nexports.default = 1;\n';
  return {
    protocol: 1,
    version: 1,
    type: "artifact",
    source: { content: source, bytes: Buffer.byteLength(source, "utf8"), sha256: "a".repeat(64) },
    compiled: { content: compiled, bytes: Buffer.byteLength(compiled, "utf8"), sha256: "b".repeat(64) },
    inputSchema: { kind: "object", shape: { goal: { kind: "string" } } },
    inputSchemaDigest: "c".repeat(64),
    versions: { sdk: "0.1.6", compiler: "7.0.2", runtime: "v26.12.1" },
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("bounded workflow source readers", () => {
  it("reads exact file bytes and rejects missing files, directories and oversized files", async () => {
    const dir = makeTemp();
    const file = join(dir, "review.ts");
    const source = "// comment\nexport default 1;\n";
    writeFileSync(file, source);
    await expect(readWorkflowSource({ input: file })).resolves.toBe(source);
    await expect(readWorkflowSource({ input: "review.ts", cwd: dir })).resolves.toBe(source);
    await expect(readWorkflowSource({ input: join(dir, "missing.ts") })).rejects.toMatchObject({
      code: "invalid_request",
    });
    await expect(readWorkflowSource({ input: dir })).rejects.toMatchObject({ code: "invalid_request" });

    const big = join(dir, "big.ts");
    writeFileSync(big, "a".repeat(262_145));
    await expect(readWorkflowSource({ input: big })).rejects.toMatchObject({ code: "source_too_large" });
    const exact = join(dir, "exact.ts");
    const exactText = "b".repeat(262_144);
    writeFileSync(exact, exactText);
    await expect(readWorkflowSource({ input: exact })).resolves.toBe(exactText);
  });

  it("reads stdin bounded, preserves bytes and rejects oversize or invalid UTF-8", async () => {
    const source = "export default 1;\n";
    await expect(
      readWorkflowSource({ input: "-", stdin: Readable.from([Buffer.from(source, "utf8")]) }),
    ).resolves.toBe(source);
    await expect(
      readWorkflowSource({
        input: "-",
        stdin: Readable.from([Buffer.from("a".repeat(200_000)), Buffer.from("b".repeat(62_145))]),
      }),
    ).rejects.toMatchObject({ code: "source_too_large" });
    await expect(
      readWorkflowSource({ input: "-", stdin: Readable.from([Buffer.from([0xff, 0xfe])]) }),
    ).rejects.toMatchObject({ code: "invalid_request" });
  });

  it("preserves an exact UTF-8 BOM from file and stdin and rejects malformed UTF-8", async () => {
    const dir = makeTemp();
    const bomSource = "\uFEFFexport default 1;\n";
    const raw = Buffer.from(bomSource, "utf8");
    expect([...raw.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const file = join(dir, "bom.ts");
    writeFileSync(file, raw);
    const fromFile = await readWorkflowSource({ input: file });
    expect(fromFile).toBe(bomSource);
    expect([...Buffer.from(fromFile, "utf8")]).toEqual([...raw]);
    const fromStdin = await readWorkflowSource({
      input: "-",
      stdin: Readable.from([raw.subarray(0, 2), raw.subarray(2)]),
    });
    expect(fromStdin).toBe(bomSource);
    expect([...Buffer.from(fromStdin, "utf8")]).toEqual([...raw]);

    const malformed = join(dir, "bad.ts");
    writeFileSync(malformed, Buffer.from([0x7b, 0xff, 0x7d]));
    await expect(readWorkflowSource({ input: malformed })).rejects.toMatchObject({
      code: "invalid_request",
    });
    await expect(
      readWorkflowSource({ input: "-", stdin: Readable.from([Buffer.from([0x7b, 0xff, 0x7d])]) }),
    ).rejects.toMatchObject({ code: "invalid_request" });
  });
});

describe("v2 validate command", () => {
  it("emits equal JSON digests for file and stdin with no private source bytes", async () => {
    const dir = makeTemp();
    const source = "export default 1;\n";
    writeFileSync(join(dir, "review.ts"), source);
    const calls: string[] = [];
    const validate = async (text: string): Promise<ArtifactEnvelope> => {
      calls.push(text);
      return fakeArtifact(text);
    };

    const fileIo = captureIo();
    const fileExit = await runValidateCommand(["review.ts", "--json"], fileIo.io, {
      cwd: dir,
      validateWorkflow: validate,
    });
    expect(fileExit).toBe(V2_EXIT_OK);
    const fileJson = JSON.parse(fileIo.stdout) as Record<string, unknown>;
    expect(fileJson["valid"]).toBe(true);
    expect(fileJson["source"]).toEqual({ bytes: Buffer.byteLength(source), sha256: "a".repeat(64) });
    expect(fileJson["compiled"]).toEqual({
      bytes: Buffer.byteLength('"use strict";\nexports.default = 1;\n'),
      sha256: "b".repeat(64),
    });
    expect(fileJson["inputSchemaDigest"]).toBe("c".repeat(64));
    expect(fileJson["versions"]).toEqual({ sdk: "0.1.6", compiler: "7.0.2", runtime: "v26.12.1" });
    expect(fileIo.stdout).not.toContain("export default");
    expect(fileIo.stderr).toBe("");

    const stdinIo = captureIo();
    const stdinExit = await runValidateCommand(["-", "--json"], stdinIo.io, {
      stdin: Readable.from([Buffer.from(source, "utf8")]),
      validateWorkflow: validate,
    });
    expect(stdinExit).toBe(V2_EXIT_OK);
    expect(JSON.parse(stdinIo.stdout)).toEqual(fileJson);
    expect(calls).toEqual([source, source]);

    const bomSource = "\uFEFFexport default 1;\n";
    const bomRaw = Buffer.from(bomSource, "utf8");
    writeFileSync(join(dir, "bom.ts"), bomRaw);
    calls.length = 0;
    const bomFileIo = captureIo();
    expect(
      await runValidateCommand(["bom.ts", "--json"], bomFileIo.io, {
        cwd: dir,
        validateWorkflow: validate,
      }),
    ).toBe(V2_EXIT_OK);
    const bomStdinIo = captureIo();
    expect(
      await runValidateCommand(["-", "--json"], bomStdinIo.io, {
        stdin: Readable.from([bomRaw]),
        validateWorkflow: validate,
      }),
    ).toBe(V2_EXIT_OK);
    expect(JSON.parse(bomStdinIo.stdout)).toEqual(JSON.parse(bomFileIo.stdout));
    expect(calls).toEqual([bomSource, bomSource]);
    expect(Buffer.from(calls[0] as string, "utf8").equals(bomRaw)).toBe(true);
  });

  it("reports precise JSON diagnostics and exit 2 for validation, usage and reader errors", async () => {
    const dir = makeTemp();
    const error = new ArgosV2Error("non_sdk_import", "non-SDK module import is not allowed (1:1)", {
      details: { diagnostics: ["non_sdk_import at 1:1"] },
    });
    const io = captureIo();
    const exit = await runValidateCommand(["-", "--json"], io.io, {
      stdin: Readable.from(["export default 1;"]),
      validateWorkflow: async () => {
        throw error;
      },
    });
    expect(exit).toBe(V2_EXIT_USAGE_OR_VALIDATION);
    const parsed = JSON.parse(io.stdout) as Record<string, unknown>;
    expect(parsed["valid"]).toBe(false);
    expect(parsed["code"]).toBe("non_sdk_import");
    expect(parsed["message"]).toBe("non-SDK module import is not allowed (1:1)");
    expect(parsed["diagnostics"]).toEqual(["non_sdk_import at 1:1"]);
    expect(parsed["errors"]).toEqual([
      {
        code: "non_sdk_import",
        message: "non-SDK module import is not allowed (1:1)",
        diagnostics: ["non_sdk_import at 1:1"],
      },
    ]);

    const human = captureIo();
    const humanExit = await runValidateCommand(["-"], human.io, {
      stdin: Readable.from(["export default 1;"]),
      validateWorkflow: async () => {
        throw error;
      },
    });
    expect(humanExit).toBe(V2_EXIT_USAGE_OR_VALIDATION);
    expect(human.stderr).toContain("non_sdk_import");
    expect(human.stderr).toContain("non-SDK module import is not allowed (1:1)");
    expect(human.stderr).toContain("  non_sdk_import at 1:1");
    expect(human.stdout).toBe("");

    const usage = captureIo();
    expect(await runV2Cli(["--help"], usage.io)).toBe(V2_EXIT_OK);
    const bad = captureIo();
    expect(await runV2Cli(["validate", "--json"], bad.io)).toBe(V2_EXIT_USAGE_OR_VALIDATION);
    expect((JSON.parse(bad.stdout) as Record<string, unknown>)["code"]).toBe("invalid_request");
    const unknownCommand = captureIo();
    expect(await runV2Cli(["run", "--json"], unknownCommand.io)).toBe(V2_EXIT_USAGE_OR_VALIDATION);
    expect((JSON.parse(unknownCommand.stdout) as Record<string, unknown>)["code"]).toBe("invalid_request");

    const missingIo = captureIo();
    const missingExit = await runValidateCommand([join(dir, "missing.ts"), "--json"], missingIo.io, {});
    expect(missingExit).toBe(V2_EXIT_USAGE_OR_VALIDATION);
    expect((JSON.parse(missingIo.stdout) as Record<string, unknown>)["code"]).toBe("invalid_request");

    const home = join(dir, "home");
    mkdirSync(home, { mode: 0o700 });
    const oversized = captureIo();
    const tooBig = await runValidateCommand(["-", "--json"], oversized.io, {
      stdin: Readable.from(["x".repeat(262_145)]),
    });
    expect(tooBig).toBe(V2_EXIT_USAGE_OR_VALIDATION);
    expect((JSON.parse(oversized.stdout) as Record<string, unknown>)["code"]).toBe("source_too_large");
    expect(readdirSync(home)).toEqual([]);
  });

  it("returns 1 only for unexpected runtime failures in human mode and hides thrown values", async () => {
    const sentinel = `sentinel-${Date.now()}-${Math.random()}`;
    const io = captureIo();
    const exit = await runValidateCommand(["-"], io.io, {
      stdin: Readable.from(["x"]),
      validateWorkflow: async () => {
        throw new Error(sentinel);
      },
    });
    expect(exit).toBe(1);
    expect(io.stderr).toContain("internal_error");
    expect(io.stderr).not.toContain(sentinel);
    const jsonIo = captureIo();
    const jsonExit = await runValidateCommand(["-", "--json"], jsonIo.io, {
      stdin: Readable.from(["x"]),
      validateWorkflow: async () => {
        throw new Error(sentinel);
      },
    });
    expect(jsonExit).toBe(V2_EXIT_USAGE_OR_VALIDATION);
    expect(JSON.parse(jsonIo.stdout).code).toBe("internal_error");
    expect(jsonIo.stdout).not.toContain(sentinel);
  });
});
