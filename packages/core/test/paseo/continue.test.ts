import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  AgentStatusInput,
  ContinueInput,
  StepExecutor,
} from "../../src/durable/context.js";

/**
 * Phase 4 of the continue-in-the-same-agent work: the pure outage predicate, the new
 * `PaseoPort.send` (message id + constant text + failure classification), and the
 * `continueReason: "outage"` field `status()` reports on an errored turn.
 *
 * `@getpaseo/client` is mocked with a scripted SDK client (the same shape
 * `client-archive.test.ts` uses), so no test here opens a socket. The adapter cases drive
 * `test/fakes/paseo.ts`, which records every `send`.
 */

interface SdkSend {
  readonly agentId: string;
  readonly text: string;
  readonly options: unknown;
}

interface Sdk {
  readonly sends: SdkSend[];
  /** Thrown by `send` when set (a daemon refusal or a transport failure). */
  failure: unknown;
}

const sdk = vi.hoisted(() => ({ current: undefined as unknown }));

vi.mock("@getpaseo/client", () => ({
  createPaseoClient: () => sdk.current,
}));

const { createPaseoPort } = await import("../../src/paseo/client.js");

const { CONTINUE_PROMPT, createAgentStepExecutor } = await import("../../src/paseo/agent-step.js");

const {
  classifyPaseoFailure,
  isConnectionError,
  isOutageNotice,
  isQuotaError,
  isQuotaNotice,
  isRequestKeyConflict,
  OUTAGE_NOTICE_MAX_LENGTH,
  PaseoUnreachableError,
} = await import("../../src/paseo/port.js");

const { isArgosError } = await import("../../src/errors.js");
const { FakePaseoPort } = await import("../fakes/paseo.js");

const NOW = 5_000;
const REQUEST_ID = "argos:run-1:build:1";

function fakeSdk(state: Sdk) {
  return {
    connect: async () => undefined,
    close: async () => undefined,
    agents: {
      ref: (agentId: string) => ({
        send: async (text: string, options?: unknown) => {
          state.sends.push({ agentId, text, options });
          if (state.failure !== undefined) throw state.failure;
        },
      }),
    },
  };
}

function setupSdk(failure?: unknown): Sdk {
  const state: Sdk = { sends: [], failure };
  sdk.current = fakeSdk(state);
  return state;
}

function statusInput(overrides: Partial<AgentStatusInput> = {}): AgentStatusInput {
  return {
    requestId: REQUEST_ID,
    label: "argos/run=run-1,argos/step=build,argos/attempt=1",
    runId: "run-1",
    stepId: "build",
    attempt: 1,
    cwd: "/tmp/argos-work",
    target: "claude/opus",
    targets: ["claude/opus"],
    outcomes: ["success", "failure"],
    outputs: ["summary"],
    outputDefs: { summary: { type: "string", required: true } },
    agentId: "paseo-agent-1",
    ...overrides,
  };
}

function continueInput(overrides: Partial<ContinueInput> = {}): ContinueInput {
  return { ...statusInput(), text: CONTINUE_PROMPT, sendIndex: 1, ...overrides };
}

function expectCode(error: unknown, code: string): void {
  expect(isArgosError(error)).toBe(true);
  if (isArgosError(error)) expect(error.code).toBe(code);
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (cause: unknown) => cause,
  );
}

/** Call the optional port method, failing loudly if the Paseo executor stopped implementing it. */
async function sendContinue(executor: StepExecutor, input: ContinueInput): Promise<unknown> {
  const run = executor.continue;
  expect(run).toBeDefined();
  if (run === undefined) throw new Error("the Paseo executor must implement continue (FR20)");
  return rejection(run.call(executor, input) as Promise<unknown>);
}

describe("isOutageNotice (FR18)", () => {
  it("matches overload, 5xx, and connection phrasings", () => {
    expect(isOutageNotice("The model is overloaded, please try again.")).toBe(true);
    expect(isOutageNotice("Provider is currently unavailable")).toBe(true);
    expect(isOutageNotice("503 Service Unavailable")).toBe(true);
    expect(isOutageNotice("Internal Server Error (500)")).toBe(true);
    expect(isOutageNotice("Bad gateway")).toBe(true);
    expect(isOutageNotice("stream error: read ECONNRESET")).toBe(true);
    expect(isOutageNotice("socket hang up")).toBe(true);
    expect(isOutageNotice("failed to connect to the provider")).toBe(true);
  });

  it("rejects an absent, empty, ordinary, or over-long error", () => {
    expect(isOutageNotice(null)).toBe(false);
    expect(isOutageNotice(undefined)).toBe(false);
    expect(isOutageNotice("")).toBe(false);
    expect(isOutageNotice("   ")).toBe(false);
    expect(isOutageNotice("Merged #57 and synced #58.")).toBe(false);
    expect(isOutageNotice("summary: expected a string")).toBe(false);

    // Exactly the cap is still a notice; one character more is a real failure report.
    const phrase = " connection reset";
    const atCap = `${"x".repeat(OUTAGE_NOTICE_MAX_LENGTH - phrase.length)}${phrase}`;
    expect(atCap).toHaveLength(OUTAGE_NOTICE_MAX_LENGTH);
    expect(isOutageNotice(atCap)).toBe(true);
    expect(isOutageNotice(`${"x".repeat(OUTAGE_NOTICE_MAX_LENGTH)}${phrase}`)).toBe(false);
  });

  it("never claims a text the quota predicate claims", () => {
    const notices = [
      "You've hit your 5-hour limit · resets 1:50am (Asia/Saigon)",
      "You've hit your weekly limit",
      "429 Too Many Requests: rate limit exceeded",
      "insufficient_quota: you have exceeded your current quota",
      "Resource exhausted (HTTP 429)",
      // The overlapping case: this matches the 5xx outage pattern *and* a quota phrasing, so it is
      // the only text that proves quota priority is real and not incidentally unreachable.
      "503 Service Unavailable: rate limit exceeded",
    ];
    for (const notice of notices) {
      expect(isQuotaNotice(notice)).toBe(true);
      expect(isOutageNotice(notice)).toBe(false);
    }
  });
});

describe("send (FR20/FR22/FR24)", () => {
  beforeEach(() => {
    sdk.current = undefined;
  });

  it("sends the adapter's constant text with messageId <requestId>#<n>", async () => {
    const port = new FakePaseoPort();
    const executor = createAgentStepExecutor({ port, now: () => NOW });
    const agent = port.seedAgent({
      labels: { "argos/launch": REQUEST_ID },
      target: "claude/opus",
      status: "error",
      errorText: "503 Service Unavailable",
      usage: { inputTokens: 12 },
    });

    await executor.continue?.(continueInput({ agentId: agent.id }));
    await executor.continue?.(continueInput({ agentId: agent.id, sendIndex: 2 }));
    expect(port.sends).toEqual([
      { agentId: agent.id, text: CONTINUE_PROMPT, messageId: `${REQUEST_ID}#1`, sendIndex: 1 },
      { agentId: agent.id, text: CONTINUE_PROMPT, messageId: `${REQUEST_ID}#2`, sendIndex: 2 },
    ]);
    // Byte for byte the exported constant, and nothing from the input is interpolated into it.
    for (const send of port.sends) expect(send.text).toBe(CONTINUE_PROMPT);
    expect(CONTINUE_PROMPT).not.toContain("run-1");
    expect(CONTINUE_PROMPT).not.toContain("build");
    expect(CONTINUE_PROMPT).not.toContain("argos:");
    expect(CONTINUE_PROMPT).not.toContain("{{");
  });

  it("forwards the message id through the SDK and never sends activeTurnBehavior", async () => {
    const state = setupSdk();
    const port = createPaseoPort({ url: "ws://fake" });
    await port.send("argos-1", CONTINUE_PROMPT, { messageId: `${REQUEST_ID}#1` });

    expect(state.sends).toEqual([
      {
        agentId: "argos-1",
        text: CONTINUE_PROMPT,
        options: { messageId: `${REQUEST_ID}#1` },
      },
    ]);
    expect(state.sends[0]?.options).not.toHaveProperty("activeTurnBehavior");
  });

  it("maps a transport failure to paseo_unreachable and keeps the password redacted", async () => {
    const password = "s3cret-daemon-password";
    setupSdk(new Error(`connection lost while authenticating (${password})`));
    const port = createPaseoPort({ url: "ws://fake", password });

    const error = await rejection(port.send("argos-1", CONTINUE_PROMPT));
    expect(error).toBeInstanceOf(PaseoUnreachableError);
    if (error instanceof Error) {
      expect(error.message).toContain("connection lost");
      expect(error.message).not.toContain(password);
      expect(error.message).toContain("***");
    }
  });

  it("surfaces a transport failure from the adapter as paseo_unreachable", async () => {
    const port = new FakePaseoPort();
    port.send = async () => {
      throw new PaseoUnreachableError("daemon down");
    };
    const executor = createAgentStepExecutor({ port, now: () => NOW });

    expectCode(await sendContinue(executor, continueInput()), "paseo_unreachable");
  });

  it("keeps a reused messageId a non-transient, non-outage, non-quota failure", async () => {
    // Measured on daemon 0.18.2: the same messageId with different text throws this and delivers
    // nothing. It is a caller bug, not an outage, so nothing may retry or park on it.
    setupSdk(new Error("agent_request_key_conflict"));
    const port = createPaseoPort({ url: "ws://fake" });

    const error = await rejection(
      port.send("argos-1", "different text", { messageId: `${REQUEST_ID}#1` }),
    );
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(PaseoUnreachableError);
    expect(isRequestKeyConflict(error)).toBe(true);
    expect(isConnectionError(error)).toBe(false);
    expect(isQuotaError(error)).toBe(false);
    expect(isOutageNotice(error instanceof Error ? error.message : String(error))).toBe(false);
    // The one classifier leaves it untouched, so the adapter reports a plain `step_failed`.
    expect(classifyPaseoFailure(error)).toBe(error);

    const adapterPort = new FakePaseoPort();
    adapterPort.send = async () => {
      throw new Error("agent_request_key_conflict");
    };
    const executor = createAgentStepExecutor({ port: adapterPort, now: () => NOW });
    expectCode(await sendContinue(executor, continueInput()), "step_failed");
  });
});

describe("status() continueReason (FR18/FR19)", () => {
  it("marks an errored turn that reported usage as continuable", async () => {
    const port = new FakePaseoPort();
    const executor = createAgentStepExecutor({ port, now: () => NOW });
    const agent = port.seedAgent({
      labels: { "argos/launch": REQUEST_ID },
      target: "claude/opus",
      status: "error",
      errorText: "502 Bad Gateway",
      usage: { inputTokens: 12, outputTokens: 3 },
    });

    const status = await executor.status(statusInput({ agentId: agent.id }));
    expect(status).toMatchObject({
      state: "done",
      errorCode: "step_failed",
      feedback: "502 Bad Gateway",
      continueReason: "outage",
    });
  });

  it("keeps a no-usage error as today's plain failure", async () => {
    const port = new FakePaseoPort();
    const executor = createAgentStepExecutor({ port, now: () => NOW });
    const agent = port.seedAgent({
      labels: { "argos/launch": REQUEST_ID },
      target: "claude/opus",
      status: "error",
      errorText: "502 Bad Gateway",
    });

    const status = await executor.status(statusInput({ agentId: agent.id }));
    expect(status).toMatchObject({ state: "done", errorCode: "step_failed" });
    expect(status).not.toHaveProperty("continueReason");
  });

  it("keeps quota the priority: an exhausted target is never a continue", async () => {
    const port = new FakePaseoPort();
    const executor = createAgentStepExecutor({ port, now: () => NOW });
    const agent = port.seedAgent({
      labels: { "argos/launch": REQUEST_ID },
      target: "claude/opus",
      status: "error",
      errorText: "You've hit your 5-hour limit · resets 1:50am (Asia/Saigon)",
      usage: { inputTokens: 12 },
    });

    const status = await executor.status(statusInput({ agentId: agent.id }));
    expect(status).toMatchObject({ state: "done", errorCode: "provider_exhausted" });
    expect(status).not.toHaveProperty("continueReason");
  });

  it("never carries it on an invalid output or an undeclared outcome", async () => {
    const port = new FakePaseoPort();
    const executor = createAgentStepExecutor({ port, now: () => NOW });
    const invalid = port.seedAgent({
      labels: { "argos/launch": REQUEST_ID },
      target: "claude/opus",
      status: "idle",
      output: { summary: 42 },
      usage: { inputTokens: 12 },
    });
    const unknownOutcome = port.seedAgent({
      labels: { "argos/launch": REQUEST_ID },
      target: "claude/opus",
      status: "idle",
      output: { summary: "ok", outcome: "exploded" },
      usage: { inputTokens: 9 },
    });

    for (const agent of [invalid, unknownOutcome]) {
      const status = await executor.status(statusInput({ agentId: agent.id }));
      expect(status).toMatchObject({ state: "done", errorCode: "invalid_output" });
      expect(status).not.toHaveProperty("continueReason");
    }
  });

  it("never carries it on a successful turn whose text mentions an outage", async () => {
    const port = new FakePaseoPort();
    const executor = createAgentStepExecutor({ port, now: () => NOW });
    const agent = port.seedAgent({
      labels: { "argos/launch": REQUEST_ID },
      target: "claude/opus",
      status: "idle",
      output: { summary: "retried after a 503 and finished", outcome: "success" },
      usage: { inputTokens: 12 },
    });

    const status = await executor.status(statusInput({ agentId: agent.id }));
    expect(status).toMatchObject({ state: "done", outcome: "success" });
    expect(status).not.toHaveProperty("continueReason");
  });
});
