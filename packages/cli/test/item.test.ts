/**
 * `argos item` CLI tests and `--json` goldens (spec 03 Phase 3 FR6).
 *
 * The stub server is contract-shaped, so these tests pin rendering, request bodies, local usage
 * refusals, and the stable error/exit mapping without touching SQLite.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runCli } from "../src/main.js";
import { capture, makeTempHome, withEnv, type TempHome } from "./support/cli.js";
import {
  ITEM_BLOCKED,
  ITEM_DETAIL,
  ITEM_EXPLAIN,
  ITEM_HISTORY,
  ITEM_INBOX_ENTRY,
  ITEM_RECHECK,
  ITEM_SUMMARY,
} from "./support/fixtures.js";
import { startStubServer, type StubServer } from "./support/stub-server.js";

const goldenDir = fileURLToPath(new URL("./golden/", import.meta.url));

interface Running {
  readonly stub: StubServer;
  readonly home: TempHome;
  restore(): void;
  close(): Promise<void>;
}

let running: Running | undefined;

beforeEach(async () => {
  const stub = await startStubServer();
  const home = makeTempHome(stub.token);
  const restore = withEnv({ ARGOS_HOME: home.home, ARGOS_PORT: String(stub.port) });
  running = {
    stub,
    home,
    restore,
    close: async () => {
      restore();
      await stub.close();
      home.cleanup();
    },
  };
});

afterEach(async () => {
  await running?.close();
  running = undefined;
});

function current(): Running {
  if (running === undefined) throw new Error("stub server is not running");
  return running;
}

async function invoke(argv: readonly string[]): Promise<{
  code: number;
  stdout: string;
  stderr: string;
  json: unknown;
}> {
  const captured = capture();
  const code = await runCli(argv, captured.io);
  const stdout = captured.stdout();
  return {
    code,
    stdout,
    stderr: captured.stderr(),
    json: stdout.trim() === "" ? undefined : (JSON.parse(stdout) as unknown),
  };
}

function expectGolden(name: string, value: unknown): void {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  const file = join(goldenDir, name);
  if (process.env["UPDATE_GOLDEN"] === "1") {
    mkdirSync(goldenDir, { recursive: true });
    writeFileSync(file, text, "utf8");
  }
  if (!existsSync(file)) {
    throw new Error(`missing golden ${file}; run with UPDATE_GOLDEN=1`);
  }
  expect(text).toBe(readFileSync(file, "utf8"));
}

describe("argos item --json", () => {
  it("item ls --json", async () => {
    const result = await invoke(["item", "ls", "--json"]);
    expect(result.code).toBe(0);
    expectGolden("item-ls.json", result.json);
    expect(result.json).toEqual({ items: [ITEM_BLOCKED, ITEM_SUMMARY] });
    expect(current().stub.requests.at(-1)).toMatchObject({ method: "GET", path: "/items" });
  });

  it("item ls --state blocked --json sends the state query", async () => {
    const result = await invoke(["item", "ls", "--state", "blocked", "--json"]);
    expect(result.code).toBe(0);
    expect(result.json).toEqual({ items: [ITEM_BLOCKED] });
  });

  it("item show --json", async () => {
    const result = await invoke(["item", "show", "item-b", "--json"]);
    expect(result.code).toBe(0);
    expectGolden("item-show.json", result.json);
    expect(result.json).toEqual(ITEM_DETAIL);
  });

  it("item history --json", async () => {
    const result = await invoke(["item", "history", "item-b", "--json"]);
    expect(result.code).toBe(0);
    expectGolden("item-history.json", result.json);
    expect(result.json).toEqual(ITEM_HISTORY);
  });

  it("item inbox --json", async () => {
    const result = await invoke(["item", "inbox", "--json"]);
    expect(result.code).toBe(0);
    expectGolden("item-inbox.json", result.json);
    expect(result.json).toEqual({ entries: [ITEM_INBOX_ENTRY] });
  });

  it("item explain --stage verify --json", async () => {
    const result = await invoke([
      "item",
      "explain",
      "item-b",
      "--stage",
      "verify",
      "--json",
    ]);
    expect(result.code).toBe(0);
    expectGolden("item-explain.json", result.json);
    expect(result.json).toEqual(ITEM_EXPLAIN);
    expect(current().stub.requests.at(-1)?.path).toBe(
      "/items/item-b/stages/verify/explain",
    );
  });

  it("item recheck --json sends version/revision/epoch CAS and prints the response", async () => {
    const result = await invoke([
      "item",
      "recheck",
      "item-b",
      "--version",
      "1",
      "--revision",
      "rev-item-b-1",
      "--epoch",
      "1",
      "--json",
    ]);
    expect(result.code).toBe(0);
    expectGolden("item-recheck.json", result.json);
    expect(result.json).toEqual(ITEM_RECHECK);
    expect(current().stub.requests.at(-1)?.body).toEqual({
      version: 1,
      revision: "rev-item-b-1",
      epoch: 1,
    });
  });

  it("maps a 409 conflict to exit 1 with the stable code and no write", async () => {
    const result = await invoke([
      "item",
      "recheck",
      "item-b",
      "--version",
      "0",
      "--revision",
      "rev-item-b-1",
      "--epoch",
      "1",
      "--json",
    ]);
    expect(result.code).toBe(1);
    expect(result.json).toEqual({
      error: {
        code: "coordination_conflict",
        message: 'coordination_conflict: coordination item "item-b": version_conflict',
      },
    });
  });
});

describe("argos item usage and human output", () => {
  it("refuses unknown flags, missing ids/stage/CAS fields, and bad state locally", async () => {
    const before = current().stub.requests.length;
    expect((await invoke(["item"])).code).toBe(1);
    expect((await invoke(["item", "nope"])).code).toBe(1);
    expect((await invoke(["item", "ls", "--state", "bogus"])).code).toBe(1);
    expect((await invoke(["item", "show"])).code).toBe(1);
    expect((await invoke(["item", "show", "item-b", "--nope"])).code).toBe(1);
    expect((await invoke(["item", "history"])).code).toBe(1);
    expect((await invoke(["item", "inbox", "extra"])).code).toBe(1);
    expect((await invoke(["item", "explain", "item-b"])).code).toBe(1);
    expect(
      (await invoke(["item", "recheck", "item-b", "--version", "1", "--epoch", "1"])).code,
    ).toBe(1);
    expect(
      (
        await invoke([
          "item",
          "recheck",
          "item-b",
          "--version",
          "x",
          "--revision",
          "rev",
          "--epoch",
          "1",
        ])
      ).code,
    ).toBe(1);
    expect(current().stub.requests.length).toBe(before);
  });

  it("renders concise human output for each subcommand", async () => {
    const ls = capture();
    expect(await runCli(["item", "ls"], ls.io)).toBe(0);
    expect(ls.stdout()).toContain("item-a");
    expect(ls.stdout()).toContain("item-b");

    const show = capture();
    expect(await runCli(["item", "show", "item-b"], show.io)).toBe(0);
    expect(show.stdout()).toContain("item item-b (shadow-pilot)");
    expect(show.stdout()).toContain("verify (verify-pr)");
    expect(show.stdout()).toContain("ev-b-inspect");

    const history = capture();
    expect(await runCli(["item", "history", "item-b"], history.io)).toBe(0);
    expect(history.stdout()).toContain("observation_applied");
    expect(history.stdout()).toContain("dispatch=dispatch-b-inspect-1");

    const inbox = capture();
    expect(await runCli(["item", "inbox"], inbox.io)).toBe(0);
    expect(inbox.stdout()).toContain("approve:item-b");

    const explain = capture();
    expect(await runCli(["item", "explain", "item-b", "--stage", "verify"], explain.io)).toBe(0);
    expect(explain.stdout()).toContain("item item-b stage verify: eligible");

    const recheck = capture();
    expect(
      await runCli(
        [
          "item",
          "recheck",
          "item-b",
          "--version",
          "1",
          "--revision",
          "rev-item-b-1",
          "--epoch",
          "1",
        ],
        recheck.io,
      ),
    ).toBe(0);
    expect(recheck.stdout()).toContain("recheck requested for item item-b");
  });
});
