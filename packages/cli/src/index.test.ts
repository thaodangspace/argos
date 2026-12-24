import { describe, expect, it } from "vitest";

import { CLI_NAME, runV2Cli } from "./index.js";

describe("@thaodangspace/argos", () => {
  it("identifies itself and exposes the v2 dispatcher", async () => {
    expect(CLI_NAME).toBe("argos");
    expect(typeof runV2Cli).toBe("function");
    let stdout = "";
    const code = await runV2Cli(["--help"], {
      stdout: (text) => {
        stdout += text;
      },
      stderr: () => undefined,
    });
    expect(code).toBe(0);
    expect(stdout).toContain("argos validate");
  });
});
