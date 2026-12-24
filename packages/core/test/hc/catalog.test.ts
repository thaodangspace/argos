/**
 * The shared `hc` target catalog used by the v2 adapter: canonical `hc/<template>` targets from
 * `templates.list`, unusable templates omitted, and alias provider normalization.
 */

import { describe, expect, it } from "vitest";

import { HC_PROVIDER, HcCatalog, hcTargetOf } from "../../src/hc/catalog.js";
import type { HcPort, HcTemplate } from "../../src/hc/port.js";

function portWith(templates: readonly HcTemplate[]): HcPort {
  return {
    hello: async () => ({ generation: 1, version: "0.1.23", core: { id: "test", name: "test" }, framed: false, methods: [], features: [] }),
    serverStatus: async () => ({ core: { id: "test", name: "test" }, pid: 1, version: "0.1.23", uptimeMs: 0, live: 0, finished: 0 }),
    templatesList: async () => [...templates],
    runTerminal: async () => { throw new Error("not used"); },
    getTerminal: async () => { throw new Error("not used"); },
    listTerminals: async () => { throw new Error("not used"); },
    sendText: async () => { throw new Error("not used"); },
    readTerminal: async () => { throw new Error("not used"); },
    killTerminal: async () => { throw new Error("not used"); },
    removeTerminal: async () => { throw new Error("not used"); },
  };
}

describe("hc catalog", () => {
  it("builds canonical hc/<template> targets from templates.list", async () => {
    const catalog = await HcCatalog.load(portWith([
      { name: "claude", description: "", command: "claude", error: null },
      { name: "codex", description: "", command: "codex", error: null },
    ]));
    expect(HC_PROVIDER).toBe("hc");
    expect(catalog.targets).toEqual(["hc/claude", "hc/codex"]);
    expect(catalog.has("hc/claude")).toBe(true);
    expect(catalog.has("herdr/claude")).toBe(true);
    expect(catalog.has("herdr-core/codex")).toBe(true);
    expect(catalog.has("claude/opus")).toBe(false);
    expect(catalog.has("hc/missing")).toBe(false);
    expect(catalog.has("claude")).toBe(false);
  });

  it("never offers a template the core marks unusable", () => {
    const catalog = HcCatalog.fromTemplates([
      { name: "claude", description: "", command: "claude", error: null },
      { name: "broken", description: "", command: "broken", error: "no such binary" },
      { name: "  ", description: "", command: "", error: null },
    ]);
    expect(catalog.targets).toEqual(["hc/claude"]);
    expect(catalog.has("hc/broken")).toBe(false);
  });

  it("normalizes a target's provider and rejects everything that is not hc", () => {
    expect(hcTargetOf("hc/claude")).toBe("hc/claude");
    expect(hcTargetOf(" Herdr-Core / claude ")).toBe("hc/claude");
    expect(hcTargetOf("hc/")).toBeUndefined();
    expect(hcTargetOf("hc")).toBeUndefined();
    expect(hcTargetOf("codex/gpt")).toBeUndefined();
  });
});
