/**
 * The `rex` port's error table (FR7, plan Phase 1 verification 4).
 *
 * One case per row: every Rex `error.code` maps to a stable Argos code through
 * {@link REX_ERROR_CODES}, the handover family is distinguishable from `step_failed` on the error
 * itself (without a second table and without a Rex string in `argosCode`), and nothing Rex says
 * about a failure beyond its code and status reaches the message. No socket, no server: `port.ts`
 * is the Node-free model Phases 2–6 build on.
 */

import { describe, expect, it } from "vitest";

import { ARGOS_ERROR_CODES } from "../../src/errors.js";
import {
  REX_ERROR_CODES,
  REX_ERROR_TEXT_LIMIT,
  REX_NOT_FOUND_CODES,
  RexCallError,
  RexTransportError,
  RexUnavailableError,
  classifyRexError,
  isRexCallError,
  isRexNotFoundCode,
  isRexTransportError,
  isRexUnavailableError,
  rexFailureCode,
  type RexErrorCode,
} from "../../src/rex/port.js";

describe("rex error codes (FR7)", () => {
  const rows = Object.entries(REX_ERROR_CODES) as [RexErrorCode, string][];

  it("has a row for every code the spec names", () => {
    expect(Object.keys(REX_ERROR_CODES).sort()).toEqual(
      [
        "bad_request",
        "client_unavailable",
        "conflict",
        "internal",
        "invalid_params",
        "method_not_found",
        "not_found",
        "not_supported",
        "refused",
        "revision_too_low",
        "session_not_found",
        "timeout",
        "too_large",
      ].sort(),
    );
  });

  it.each(rows)("maps %s to a stable Argos code", (code, argosCode) => {
    expect(classifyRexError(code)).toBe(argosCode);
    // A table row must name a code that exists; a typo would otherwise only surface in production.
    expect(ARGOS_ERROR_CODES).toContain(argosCode);

    const error = new RexCallError(code, "session.attach", { status: 400 });
    expect(error.rexCode).toBe(code);
    expect(error.argosCode).toBe(argosCode);
    expect(isRexCallError(error)).toBe(true);
    // The Rex code is not the Argos code: nothing downstream can match on it by accident.
    expect(error.argosCode).not.toBe(code);
    expect(error.notFound).toBe(isRexNotFoundCode(code));
    expect(error.status).toBe(400);
    expect(error.message).toBe("rex session.attach failed");
  });

  it("maps the two request-shape codes and the conflict row exactly", () => {
    expect(classifyRexError("bad_request")).toBe("invalid_request");
    expect(classifyRexError("invalid_params")).toBe("invalid_request");
    expect(classifyRexError("conflict")).toBe("step_failed");
  });

  it("keeps the not-found family in the handover path, distinct from step_failed", () => {
    expect([...REX_NOT_FOUND_CODES].sort()).toEqual([
      "method_not_found",
      "not_found",
      "session_not_found",
    ]);
    for (const code of REX_NOT_FOUND_CODES) {
      expect(classifyRexError(code)).toBe("agent_missing");
      expect(classifyRexError(code)).not.toBe("step_failed");
      const error = new RexCallError(code, "block.method", { status: 404 });
      expect(error.notFound).toBe(true);
      expect(error.argosCode).toBe("agent_missing");
    }
    expect(isRexNotFoundCode("conflict")).toBe(false);
    expect(new RexCallError("conflict", "block.close").notFound).toBe(false);
  });

  it("treats a code Argos has never seen as a step failure", () => {
    expect(classifyRexError("a_code_from_a_newer_rex")).toBe("step_failed");
    expect(classifyRexError("")).toBe("step_failed");
    expect(new RexCallError("a_code_from_a_newer_rex", "session.list").argosCode).toBe(
      "step_failed",
    );
    // A code arriving with surrounding whitespace is still the same code.
    expect(classifyRexError("  not_found  ")).toBe("agent_missing");
  });

  it("bounds its own text and never keeps Rex's message", () => {
    const long = "x".repeat(REX_ERROR_TEXT_LIMIT * 3);
    const error = new RexCallError("bad_request", "block.close", {
      status: 400,
      detail: long,
    });
    expect(error.message.length).toBeLessThanOrEqual(REX_ERROR_TEXT_LIMIT + 20);
    expect(error.message.startsWith("rex block.close failed: xxx")).toBe(true);
    // The Rex reply's own `message` is not an argument of RexCallError at all: it echoes request
    // values (a bad id comes back as `invalid session ID UUID: …`).
    expect(error.message).not.toContain("invalid session ID");
  });
});

describe("rex failure classification (FR7)", () => {
  it("routes each error class to one Argos code", () => {
    expect(rexFailureCode(new RexCallError("not_found", "block.close"))).toBe("agent_missing");
    expect(rexFailureCode(new RexTransportError("connection refused"))).toBe(
      "executor_unreachable",
    );
    expect(rexFailureCode(new RexUnavailableError("no common revision"))).toBe(
      "executor_unavailable",
    );
    expect(rexFailureCode(new Error("anything else"))).toBe("step_failed");
    expect(rexFailureCode(new Error("anything else"), "invalid_output")).toBe("invalid_output");
  });

  it("narrows its three error classes", () => {
    expect(isRexTransportError(new RexTransportError("x"))).toBe(true);
    expect(isRexTransportError(new RexCallError("internal", "x"))).toBe(false);
    expect(isRexUnavailableError(new RexUnavailableError("x"))).toBe(true);
    expect(isRexUnavailableError(new RexTransportError("x"))).toBe(false);
    expect(isRexCallError(new RexUnavailableError("x"))).toBe(false);
    expect(isRexCallError({ argosCode: "agent_missing" })).toBe(false);
  });

  it("carries the endpoint on a transport error and the server side on an unavailable one", () => {
    const transport = new RexTransportError("cannot reach the rex server", {
      endpoint: "unix /tmp/rex.sock",
    });
    expect(transport.argosCode).toBe("executor_unreachable");
    expect(transport.endpoint).toBe("unix /tmp/rex.sock");

    const unavailable = new RexUnavailableError("api_revision 25 is too new", {
      serverRevision: 25,
      serverProtocol: "rex.control.v1",
    });
    expect(unavailable.argosCode).toBe("executor_unavailable");
    expect(unavailable.serverRevision).toBe(25);
    expect(unavailable.serverProtocol).toBe("rex.control.v1");

    const silent = new RexUnavailableError("no welcome");
    expect(silent.serverRevision).toBeNull();
    expect(silent.serverProtocol).toBeNull();
  });
});
