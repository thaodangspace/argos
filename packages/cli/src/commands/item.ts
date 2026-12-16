/**
 * `argos item` (spec 03 Phase 3 FR6) — the operator's read-only view of coordination items.
 *
 * Parsed by hand in the same shape as `commands/schedule.ts`; every call goes through `argos serve`
 * over `@thaodangspace/argos-core/rpc`. The CLI never opens SQLite, never imports the durable host,
 * and never writes facts. `recheck` only asks the server to re-read the item under the supplied
 * version/revision/epoch CAS.
 */

import type {
  ItemDetail,
  ItemExplainResponse,
  ItemHistoryResponse,
  ItemRecheckResponse,
  InboxListResponse,
  ItemListQuery,
  ItemListResponse,
} from "@thaodangspace/argos-core/rpc";

import { flag, rejectUnknownFlags, type ParsedArgs } from "../args.js";
import { EXIT_RUNTIME, type CliIo } from "../output.js";
import { withRpc, type RpcCommandResult } from "../rpc-command.js";

const ITEM_STATES = ["new", "blocked", "ready", "running", "done", "failed", "cancelled"] as const;
type ItemState = (typeof ITEM_STATES)[number];

function usage(io: CliIo, message: string): number {
  io.stderr(`argos: ${message}\n`);
  return EXIT_RUNTIME;
}

function isItemState(value: string): value is ItemState {
  return (ITEM_STATES as readonly string[]).includes(value);
}

function parseInteger(raw: string, name: string, min: number): number | undefined {
  if (!/^\d+$/.test(raw)) return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min) return undefined;
  return value;
}

function reasonLine(reasons: readonly { readonly code: string }[]): string {
  const texts = reasons.map((reason) => {
    const record = reason as unknown as Record<string, unknown>;
    const extra = ["fact", "itemId", "stageId", "resource", "ownerDispatchId", "claimId", "operationId"]
      .map((key) => {
        const value = record[key];
        return typeof value === "string" ? `${key}=${value}` : undefined;
      })
      .filter((value): value is string => value !== undefined);
    return extra.length === 0 ? reason.code : `${reason.code}(${extra.join(",")})`;
  });
  return texts.join(", ");
}

function explainHuman(id: string, stage: string, response: ItemExplainResponse): string {
  const verdict = response.eligible ? "eligible" : "blocked";
  const tail =
    response.reasons.length === 0 ? "" : `: ${reasonLine(response.reasons)}`;
  return (
    `item ${id} stage ${stage}: ${verdict}${tail}` +
    ` (version ${response.observedVersion}, epoch ${response.epoch}, policy ${response.policyHash})`
  );
}

function listHuman(items: ItemListResponse["items"]): string {
  if (items.length === 0) return "no items";
  const lines = [
    ["ID".padEnd(28), "STATE".padEnd(10), "REVISION".padEnd(20), "EPOCH", "VERSION", "NAMESPACE"]
      .join(" ")
      .trimEnd(),
  ];
  for (const item of items) {
    lines.push(
      [
        item.id.padEnd(28),
        item.state.padEnd(10),
        item.revision.padEnd(20),
        String(item.epoch).padEnd(5),
        String(item.version).padEnd(7),
        item.namespace,
      ]
        .join(" ")
        .trimEnd(),
    );
  }
  return lines.join("\n");
}

function showHuman(detail: ItemDetail): string {
  const { item } = detail;
  const lines = [
    `item ${item.id} (${item.namespace})`,
    `  state     ${item.state} (version ${item.version}, epoch ${item.epoch}, revision ${item.revision})`,
    `  external  ${item.externalKey}`,
    `  policy    ${item.policyHash}`,
  ];
  if (detail.policy !== undefined) {
    lines.push(
      `  stages    ${detail.stages
        .map(
          (stage) =>
            `${stage.stageId} (${stage.playbook}): ${stage.evaluation.eligible ? "eligible" : "blocked"}` +
            (stage.evaluation.reasons.length === 0 ? "" : ` [${reasonLine(stage.evaluation.reasons)}]`),
        )
        .join("; ")}`,
    );
  }
  if (item.blockers !== undefined && item.blockers.length > 0) {
    lines.push(
      `  blockers  ${item.blockers
        .map((blocker) => `${blocker.code}${blocker.scope === undefined ? "" : `/${blocker.scope}`}`)
        .join(", ")}`,
    );
  }
  if (item.dependencies !== undefined && item.dependencies.length > 0) {
    lines.push(
      `  deps      ${item.dependencies.map((dep) => `${dep.itemId}:${dep.fact}`).join(", ")}`,
    );
  }
  lines.push(
    `  evidence  ${detail.evidence.length}; claims ${detail.claims.length}; attempts ${detail.attempts.length}; operations ${detail.operations.length}`,
  );
  for (const evidence of detail.evidence) {
    lines.push(
      `  fact      ${evidence.fact} (${evidence.producer}) epoch ${evidence.epoch} revision ${evidence.revision} [${evidence.id}]`,
    );
  }
  for (const claim of detail.claims) {
    lines.push(
      `  claim     ${claim.resourceKey} ${claim.status} held by ${claim.ownerDispatchId}`,
    );
  }
  return lines.join("\n");
}

function historyHuman(history: ItemHistoryResponse): string {
  const lines = [`item ${history.item.id} history (${history.events.length} event(s))`];
  for (const event of history.events) {
    const parts = [String(event.seq).padStart(3, "0"), new Date(event.at).toISOString(), event.kind];
    if (event.revision !== undefined) parts.push(`rev=${event.revision}`);
    if (event.epoch !== undefined) parts.push(`epoch=${event.epoch}`);
    if (event.stageId !== undefined) parts.push(`stage=${event.stageId}`);
    if (event.dispatchId !== undefined) parts.push(`dispatch=${event.dispatchId}`);
    if (event.runId !== undefined) parts.push(`run=${event.runId}`);
    if (event.detail !== undefined) parts.push(event.detail);
    lines.push(parts.join(" "));
  }
  return lines.join("\n");
}

function inboxHuman(entries: InboxListResponse["entries"]): string {
  if (entries.length === 0) return "no open inbox entries";
  const lines = [["INBOX".padEnd(28), "ITEM".padEnd(16), "REVISION".padEnd(16), "REASON"].join(" ").trimEnd()];
  for (const entry of entries) {
    lines.push(
      [
        entry.id.padEnd(28),
        entry.itemId.padEnd(16),
        entry.revision.padEnd(16),
        entry.reasonKey,
      ]
        .join(" ")
        .trimEnd(),
    );
  }
  return lines.join("\n");
}

// ------------------------------------------------------------------ commands

export async function itemCommand(args: ParsedArgs, io: CliIo): Promise<number> {
  const [sub, ...rest] = args.positionals;
  if (sub === "ls") return lsCommand(args, io, rest);
  if (sub === "show") return showCommand(args, io, rest);
  if (sub === "history") return historyCommand(args, io, rest);
  if (sub === "inbox") return inboxCommand(args, io, rest);
  if (sub === "explain") return explainCommand(args, io, rest);
  if (sub === "recheck") return recheckCommand(args, io, rest);
  return usage(
    io,
    "item needs a sub-command (ls | show <id> | history <id> | inbox | explain <id> --stage <stage> | recheck <id> --version <n> --revision <rev> --epoch <n>)",
  );
}

async function lsCommand(
  args: ParsedArgs,
  io: CliIo,
  positionals: readonly string[],
): Promise<number> {
  const unknown = rejectUnknownFlags(args, ["state"]);
  if (unknown !== undefined) return usage(io, unknown);
  if (positionals.length > 0) return usage(io, "item ls takes no arguments");
  const rawState = flag(args, "state");
  if (rawState !== undefined && !isItemState(rawState)) {
    return usage(io, `--state must be one of ${ITEM_STATES.join(", ")}`);
  }
  const query: ItemListQuery = rawState === undefined ? {} : { state: rawState };
  return withRpc(io, args.json, async (client): Promise<RpcCommandResult> => {
    const response = await client.listItems(query);
    return { jsonValue: response, human: listHuman(response.items) };
  });
}

async function showCommand(
  args: ParsedArgs,
  io: CliIo,
  positionals: readonly string[],
): Promise<number> {
  const unknown = rejectUnknownFlags(args, []);
  if (unknown !== undefined) return usage(io, unknown);
  const id = positionals[0];
  if (id === undefined) return usage(io, "item show needs an item id");
  if (positionals.length > 1) return usage(io, "item show takes exactly one item id");
  return withRpc(io, args.json, async (client): Promise<RpcCommandResult> => {
    const detail = await client.getItem(id);
    return { jsonValue: detail, human: showHuman(detail) };
  });
}

async function historyCommand(
  args: ParsedArgs,
  io: CliIo,
  positionals: readonly string[],
): Promise<number> {
  const unknown = rejectUnknownFlags(args, []);
  if (unknown !== undefined) return usage(io, unknown);
  const id = positionals[0];
  if (id === undefined) return usage(io, "item history needs an item id");
  if (positionals.length > 1) return usage(io, "item history takes exactly one item id");
  return withRpc(io, args.json, async (client): Promise<RpcCommandResult> => {
    const history = await client.getItemHistory(id);
    return { jsonValue: history, human: historyHuman(history) };
  });
}

async function inboxCommand(
  args: ParsedArgs,
  io: CliIo,
  positionals: readonly string[],
): Promise<number> {
  const unknown = rejectUnknownFlags(args, []);
  if (unknown !== undefined) return usage(io, unknown);
  if (positionals.length > 0) return usage(io, "item inbox takes no arguments");
  return withRpc(io, args.json, async (client): Promise<RpcCommandResult> => {
    const response: InboxListResponse = await client.listInbox();
    return { jsonValue: response, human: inboxHuman(response.entries) };
  });
}

async function explainCommand(
  args: ParsedArgs,
  io: CliIo,
  positionals: readonly string[],
): Promise<number> {
  const unknown = rejectUnknownFlags(args, ["stage"]);
  if (unknown !== undefined) return usage(io, unknown);
  const id = positionals[0];
  if (id === undefined) return usage(io, "item explain needs an item id");
  if (positionals.length > 1) return usage(io, "item explain takes exactly one item id");
  const stage = flag(args, "stage");
  if (stage === undefined) return usage(io, "item explain needs --stage <stage>");
  return withRpc(io, args.json, async (client): Promise<RpcCommandResult> => {
    const evaluation = await client.explainItemStage(id, stage);
    return { jsonValue: evaluation, human: explainHuman(id, stage, evaluation) };
  });
}

async function recheckCommand(
  args: ParsedArgs,
  io: CliIo,
  positionals: readonly string[],
): Promise<number> {
  const unknown = rejectUnknownFlags(args, ["version", "revision", "epoch"]);
  if (unknown !== undefined) return usage(io, unknown);
  const id = positionals[0];
  if (id === undefined) return usage(io, "item recheck needs an item id");
  if (positionals.length > 1) return usage(io, "item recheck takes exactly one item id");
  const rawVersion = flag(args, "version");
  const rawEpoch = flag(args, "epoch");
  const revision = flag(args, "revision");
  if (rawVersion === undefined) return usage(io, "item recheck needs --version <n>");
  if (rawEpoch === undefined) return usage(io, "item recheck needs --epoch <n>");
  if (revision === undefined) return usage(io, "item recheck needs --revision <revision>");
  const version = parseInteger(rawVersion, "version", 0);
  if (version === undefined) return usage(io, "--version must be a non-negative integer");
  const epoch = parseInteger(rawEpoch, "epoch", 1);
  if (epoch === undefined) return usage(io, "--epoch must be a positive integer");
  return withRpc(io, args.json, async (client): Promise<RpcCommandResult> => {
    const result: ItemRecheckResponse = await client.recheckItem(id, {
      version,
      revision,
      epoch,
    });
    const verb = result.status === "duplicate" ? "already requested" : "requested";
    return {
      jsonValue: result,
      human: `recheck ${verb} for item ${result.itemId} (version ${result.version}, revision ${result.revision}, epoch ${result.epoch})`,
    };
  });
}
