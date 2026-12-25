/**
 * Server-side `gate.*` RPC handlers for the Argos v2 daemon.
 *
 * `gate.list` projects only pending voluntary gates (bounded question/choices, no replay data).
 * `gate.decide` delegates to the durable host, which authenticates the decision request, accepts
 * the first valid winner with its idempotency receipt in one commit, and returns the prior
 * response for an identical receipt replay. Results are parsed by strict protocol schemas.
 */

import type { GateDocumentValue } from "../durable/documents.js";
import type { CheckoutAcknowledgementRecord } from "../durable/checkout.js";
import type { GateDecisionRecord, GateDecisionRequestOptions } from "../durable/gates.js";
import { ArgosV2Error } from "../errors.js";
import {
  CheckoutAcknowledgeParamsSchema,
  CheckoutAcknowledgeResultSchema,
  GateDecideParamsSchema,
  GateDecideResultSchema,
  GateListParamsSchema,
  GateListResultSchema,
  parseStrictResult,
  type CheckoutAcknowledgeResult,
  type GateDecideResult,
  type GateListResult,
} from "./protocol.js";
import { gateSummaryFromDocument } from "./summary.js";

export interface V2GateRpcHost {
  listGates?(runId?: string): Promise<GateDocumentValue[]>;
  decideGate?(
    runId: string,
    gateId: string,
    decision: string,
    options?: GateDecisionRequestOptions,
  ): Promise<GateDecisionRecord>;
  acknowledgeCheckout?(
    runId: string,
    attempt: string,
    generation: number,
    checkout: string,
  ): Promise<CheckoutAcknowledgementRecord>;
}

export type GateRpcMethod = "gate.list" | "gate.decide" | "checkout.acknowledge";

function requireMethod(method: string): GateRpcMethod {
  if (
    method === "gate.list" ||
    method === "gate.decide" ||
    method === "checkout.acknowledge"
  ) {
    return method;
  }
  throw new ArgosV2Error("method_not_allowed", `unsupported daemon method ${method}`);
}

export async function handleDecisionsRpc(
  method: GateRpcMethod,
  params: unknown,
  host: V2GateRpcHost,
): Promise<GateListResult | GateDecideResult | CheckoutAcknowledgeResult> {
  const checked = requireMethod(method);
  switch (checked) {
    case "gate.list": {
      const parsed = parseStrictResult(
        GateListParamsSchema,
        params,
        "invalid_params",
        "gate.list params",
      );
      if (host.listGates === undefined) {
        throw new ArgosV2Error("method_not_allowed", "this daemon host cannot list gates");
      }
      const gates = await host.listGates(parsed.runId);
      return parseStrictResult(
        GateListResultSchema,
        { gates: gates.map(gateSummaryFromDocument) },
        "internal_error",
        "gate.list result",
      );
    }
    case "gate.decide": {
      const parsed = parseStrictResult(
        GateDecideParamsSchema,
        params,
        "invalid_params",
        "gate.decide params",
      );
      if (host.decideGate === undefined) {
        throw new ArgosV2Error("method_not_allowed", "this daemon host cannot decide gates");
      }
      const decided = await host.decideGate(parsed.runId, parsed.gateId, parsed.decision, {
        ...(parsed.comment === undefined ? {} : { comment: parsed.comment }),
        ...(parsed.decidedBy === undefined ? {} : { decidedBy: parsed.decidedBy }),
        ...(parsed.decidedVia === undefined ? {} : { decidedVia: parsed.decidedVia }),
        ...(parsed.clientRequestId === undefined
          ? {}
          : { clientRequestId: parsed.clientRequestId }),
      });
      return parseStrictResult(
        GateDecideResultSchema,
        {
          runId: decided.runId,
          gateId: decided.gateId,
          decision: decided.decision,
          decidedAt: decided.decidedAt,
          ...(decided.comment === undefined ? {} : { comment: decided.comment }),
          ...(decided.decidedBy === undefined ? {} : { decidedBy: decided.decidedBy }),
          ...(decided.decidedVia === undefined ? {} : { decidedVia: decided.decidedVia }),
        },
        "internal_error",
        "gate.decide result",
      );
    }
    case "checkout.acknowledge": {
      const parsed = parseStrictResult(
        CheckoutAcknowledgeParamsSchema,
        params,
        "invalid_params",
        "checkout.acknowledge params",
      );
      if (host.acknowledgeCheckout === undefined) {
        throw new ArgosV2Error(
          "method_not_allowed",
          "this daemon host cannot acknowledge checkout holds",
        );
      }
      const acknowledged = await host.acknowledgeCheckout(
        parsed.runId,
        parsed.attempt,
        parsed.generation,
        parsed.checkout,
      );
      return parseStrictResult(
        CheckoutAcknowledgeResultSchema,
        {
          runId: acknowledged.runId,
          attempt: acknowledged.attempt,
          generation: acknowledged.generation,
          checkout: acknowledged.checkout,
          acknowledgedAt: acknowledged.acknowledgedAt,
          mode: acknowledged.mode,
        },
        "internal_error",
        "checkout.acknowledge result",
      );
    }
  }
}
