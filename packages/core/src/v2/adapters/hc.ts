/**
 * Argos v2 `hc` (herdr-core) worker adapter.
 *
 * This adapter reuses only the Phase 4 transport port and template catalog below `src/hc/`. It
 * does not reuse v1 automatic handover, fallback targets, or scalar output normalization. A
 * frozen attempt identity (executor, target, project, attempt number, stable launch ID, bounded
 * name and labels) is issued once; a lost launch reply is reconciled by querying the frozen
 * labels for a unique verified terminal (never by name alone), and ambiguity or inability to prove
 * absence suspends as `launch_uncertain` instead of creating a replacement. Status checks protocol
 * and exit before reading exactly one bounded structured result against the frozen schema.
 * Cleanup kills a live terminal before removing it and reports unresolved cleanup explicitly.
 */

import {
  HcKindError,
  HcTransportError,
  HC_PROTOCOL_GENERATION,
  normalizeHcKind,
  type HcPort,
  type HcReadResult,
  type HcTerminal,
  type HcTemplate,
} from "../../hc/port.js";
import { HcCatalog } from "../../hc/catalog.js";
import { normalizeAgentCommandArgs } from "../contracts.js";
import { isArgosV2Error } from "../errors.js";
import type { JsonValue } from "../json.js";
import {
  WORKER_LABEL_VALUE_PATTERN,
  WORKER_LABELS,
  WORKER_NAME_PATTERN,
  validateWorkerLabels,
  validateWorkerName,
} from "./registry.js";
import type {
  WorkerAdapterCapabilities,
  WorkerAdoptionResult,
  WorkerAttemptAdapter,
  WorkerAttemptIdentity,
  WorkerAttemptOutcome,
  WorkerCleanupContext,
  WorkerCleanupResult,
  WorkerHandle,
  WorkerLaunchResult,
  WorkerPrepareResult,
  WorkerStatusResult,
} from "./port.js";
import { isRecoverableOperationFailure } from "./port.js";
import { parseBoundedSessionResult, parseBoundedStructuredResult } from "./result.js";

/**
 * Default bounded `terminal.read` history window: `lines: 0` requests the screen window only (120
 * lines on tested hc). `complete: true` from hc certifies only that requested window, never the
 * full transcript, so completeness is proved by the independently verifiable result framing in
 * `result.ts` instead of by the window flag.
 */
export const HC_WORKER_READ_LINES = 0;

/** First line prefix of a session-capable template's prompt envelope. */
export const HC_SESSION_PROMPT_PREFIX = "ARGOS_V2_SESSION_V1 ";
/** Warning delivered to a resumed session because its checkout lease is not held between sends. */
export const HC_SESSION_CHECKOUT_NOTICE =
  "the checkout is not held between messages; files may have changed since the previous message";

/** Build the private prompt envelope for one session send (raw prompts are unchanged otherwise). */
export function buildHcSessionPrompt(prompt: string, resume: string | undefined): string {
  return `${HC_SESSION_PROMPT_PREFIX}${JSON.stringify({
    prompt,
    resume: resume ?? null,
    checkoutNotice: resume === undefined ? null : HC_SESSION_CHECKOUT_NOTICE,
  })}`;
}

/**
 * hc runs as the operator's local process and this adapter creates no separate checkout or
 * read-only sandbox. It therefore accepts the trusted `read-only` and `shared-checkout` write
 * intents (neither is enforced at the worker) while dispatch requires the admitted matching
 * exclusive checkout owner for `shared-checkout`. `isolated-worktree` is refused before launch
 * until a verified separate checkout exists; both enforcement flags remain honestly false.
 */
export const HC_WORKER_CAPABILITIES: WorkerAdapterCapabilities = Object.freeze({
  executor: "hc",
  identity: "labels",
  adoption: "verified-unique",
  status: "poll",
  result: "structured-json",
  cleanup: "kill-then-remove",
  metering: "none",
  accessModes: Object.freeze(["read-only", "shared-checkout"] as const),
  enforcesReadOnly: false,
  enforcesWorktreeIsolation: false,
});

export interface HcWorkerAdapterOptions {
  /** The existing hc port (production client or deterministic test fake). */
  readonly port: HcPort;
  /** Template catalog offered by the core; defaults to `HcCatalog.load(port)` lazily at launch. */
  readonly catalog?: HcCatalog;
  /** Template list alternative to a loaded catalog (tests supply synthetic templates). */
  readonly templates?: readonly HcTemplate[];
  /** Bound on history lines requested from `terminal.read`; default 0 (screen window). */
  readonly readLines?: number;
  /** Explicit nonsecret route digest override; defaults to the port's `routingIdentity`. */
  readonly routingIdentity?: string;
}

const ROUTING_IDENTITY_PATTERN = /^[0-9a-f]{64}$/u;

function normalizeRoutingIdentity(value: unknown): string | null {
  return typeof value === "string" && ROUTING_IDENTITY_PATTERN.test(value) ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorName(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null) {
    const name = (error as { name?: unknown }).name;
    return typeof name === "string" ? name : undefined;
  }
  return undefined;
}

function isTransportFailure(error: unknown): boolean {
  return error instanceof HcTransportError || errorName(error) === "HcTransportError";
}

interface HcErrorShape {
  readonly kind: string;
  readonly method: string;
}

function hcKindErrorOf(error: unknown): HcErrorShape | undefined {
  if (error instanceof HcKindError) return { kind: normalizeHcKind(error.kind), method: error.method };
  if (errorName(error) !== "HcKindError") return undefined;
  const record = error as { kind?: unknown; method?: unknown };
  const kind = normalizeHcKind(record.kind);
  return { kind, method: typeof record.method === "string" ? record.method : "hc" };
}

/** Canonical `hc/<template>` target to the template name, or undefined for another executor. */
export function hcTemplateOfTarget(target: string): string | undefined {
  if (!target.startsWith("hc/")) return undefined;
  const template = target.slice("hc/".length);
  if (
    template.length === 0 ||
    template.length > 128 ||
    template.includes("\0") ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(template)
  ) {
    return undefined;
  }
  return template;
}

function boundedMessage(message: string): string {
  return message.replaceAll("\0", " ").slice(0, 500) || "hc worker failed";
}

function promptOf(request: WorkerAttemptIdentity): string | undefined {
  if (!isRecord(request.args)) return undefined;
  const prompt = request.args["prompt"];
  return typeof prompt === "string" ? prompt : undefined;
}

interface HcSessionSend {
  readonly prompt: string;
  readonly resume?: string;
}

function sessionSendOf(request: WorkerAttemptIdentity): HcSessionSend | null {
  try {
    const args = normalizeAgentCommandArgs(request.args);
    if (args.session !== true) return null;
    return {
      prompt: args.prompt,
      ...(args.resume === undefined ? {} : { resume: args.resume }),
    };
  } catch {
    return null;
  }
}

/** The first message hc delivers: a private session envelope for session sends, raw otherwise. */
function launchPromptOf(request: WorkerAttemptIdentity): string | undefined {
  const session = sessionSendOf(request);
  if (session === null) return promptOf(request);
  return buildHcSessionPrompt(session.prompt, session.resume);
}

function prepareKeyOf(request: WorkerAttemptIdentity): string {
  return JSON.stringify([
    request.runId,
    request.operationKey,
    request.invocationId,
    request.branchPath,
    request.ordinal,
    request.kind,
    request.attempt,
    request.launchId,
    request.executor,
    request.target,
    request.role,
    request.projectRoot,
    request.projectMatchedRoot,
    request.name,
    Object.entries(request.labels).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
    launchPromptOf(request) ?? null,
  ]);
}

function validateFrozenLaunch(request: WorkerAttemptIdentity, capabilities: WorkerAdapterCapabilities): string | null {
  try {
    validateWorkerName(request.name);
    validateWorkerLabels(request.labels);
  } catch (error) {
    return isArgosV2Error(error) ? error.message : "worker identity is invalid";
  }
  if (!WORKER_NAME_PATTERN.test(request.name)) return "worker name is invalid";
  if (Object.keys(request.labels).length === 0) return "worker labels are missing";
  const hash = request.labels[WORKER_LABELS.launch];
  if (typeof hash !== "string" || !/^[0-9a-f]{64}$/u.test(hash)) {
    return "worker launch label is missing";
  }
  if (typeof request.labels[WORKER_LABELS.run] !== "string" || request.labels[WORKER_LABELS.run] !== request.runId) {
    return "worker run label does not match the frozen identity";
  }
  if (request.labels[WORKER_LABELS.attempt] !== String(request.attempt)) {
    return "worker attempt label does not match the frozen identity";
  }
  if (request.labels[WORKER_LABELS.executor] !== request.executor) {
    return "worker executor label does not match the frozen identity";
  }
  if (!capabilities.accessModes.includes(request.workerWriteMode)) {
    return `hc worker adapter does not accept access mode ${request.workerWriteMode}`;
  }
  if (request.requireCostCap && capabilities.metering !== "cost") {
    return "a required cost cap cannot be enforced because hc reports no usage";
  }
  if (hcTemplateOfTarget(request.target) === undefined) {
    return "hc worker target must be a canonical hc/<template>";
  }
  if (promptOf(request) === undefined) return "hc worker prompt is missing";
  let args: ReturnType<typeof normalizeAgentCommandArgs>;
  try {
    args = normalizeAgentCommandArgs(request.args);
  } catch {
    return "hc worker arguments are invalid";
  }
  // Templates normalize leading whitespace before recognizing the first-line session envelope,
  // so ordinary prompts are checked after the same leading-whitespace normalization.
  if (args.session !== true && args.prompt.trimStart().startsWith(HC_SESSION_PROMPT_PREFIX)) {
    return "ordinary hc worker prompts may not start with the reserved session prompt prefix";
  }
  for (const value of Object.values(request.labels)) {
    if (!WORKER_LABEL_VALUE_PATTERN.test(value)) return "worker label value is invalid";
  }
  return null;
}

/**
 * A terminal must resolve to either the recorded template argv form (the fake port, only when the
 * trusted template command is exactly the template name) or the exact real `sh -c <command>`
 * wrapper whose command equals the trusted template command from `templates.list`.
 */
function argvMatchesTrustedTemplate(
  argv: readonly string[],
  template: string,
  trustedCommand: string,
  prompt: string | undefined,
): boolean {
  if (trustedCommand.length === 0 || trustedCommand.trim().length === 0) return false;
  if (trustedCommand === template) {
    if (argv.length === 1 && argv[0] === template) return true;
    if (prompt !== undefined && argv.length === 2 && argv[0] === template && argv[1] === prompt) return true;
  }
  return (
    argv.length === 3 &&
    (argv[0] === "sh" || argv[0] === "/bin/sh") &&
    argv[1] === "-c" &&
    argv[2] === trustedCommand
  );
}

function terminalMatches(
  request: WorkerAttemptIdentity,
  terminal: HcTerminal,
  trustedCommand: string | undefined,
): { readonly ok: true; readonly handle: WorkerHandle } | { readonly ok: false; readonly reason: string } {
  if (typeof terminal.address !== "string" || terminal.address.length === 0 || terminal.address.length > 128) {
    return { ok: false, reason: "hc terminal address is missing" };
  }
  for (const [key, expected] of Object.entries(request.labels)) {
    if (terminal.labels[key] !== expected) {
      return { ok: false, reason: "hc terminal labels do not match the frozen launch identity" };
    }
  }
  if (terminal.name !== null && terminal.name !== request.name) {
    return { ok: false, reason: "hc terminal name does not match the frozen launch identity" };
  }
  const template = hcTemplateOfTarget(request.target);
  if (template === undefined || terminal.template !== template) {
    return { ok: false, reason: "hc terminal target does not match the frozen target" };
  }
  if (trustedCommand === undefined || trustedCommand.length === 0 || trustedCommand.trim().length === 0) {
    return { ok: false, reason: "hc template command is not available for verification" };
  }
  if (!argvMatchesTrustedTemplate(terminal.argv, template, trustedCommand, launchPromptOf(request))) {
    return { ok: false, reason: "hc terminal argv does not match the trusted template command" };
  }
  if (terminal.cwd !== request.projectRoot) {
    return { ok: false, reason: "hc terminal working directory does not match the frozen project" };
  }
  return {
    ok: true,
    handle: {
      address: terminal.address,
      name: terminal.name,
      target: request.target,
      projectRoot: request.projectRoot,
    },
  };
}

function statusProtocolOk(terminal: HcTerminal): boolean {
  const word = terminal.status?.state;
  return word === null || word === undefined || word === "done";
}

function statusOk(terminal: HcTerminal): boolean {
  if (terminal.state !== "finished") return false;
  if (!statusProtocolOk(terminal)) return false;
  if (terminal.signal !== null) return false;
  return terminal.exit_code === 0;
}

function outcomeFailure(
  code: "operation_failed" | "invalid_output",
  message: string,
  retryable = isRecoverableOperationFailure(code),
  confirmed = true,
): WorkerAttemptOutcome {
  return {
    status: "failed",
    failure: { code, message: boundedMessage(message) },
    confirmed,
    retryable,
  };
}

export function createHcWorkerAdapter(options: HcWorkerAdapterOptions): WorkerAttemptAdapter {
  const { port } = options;
  const capabilities = HC_WORKER_CAPABILITIES;
  const routingIdentity = normalizeRoutingIdentity(
    options.routingIdentity ?? port.routingIdentity,
  );
  const readLines = options.readLines ?? HC_WORKER_READ_LINES;
  let catalog: HcCatalog | undefined = options.catalog;
  const templateCommands = new Map<string, string>();
  let templatesLoaded = false;
  const rememberTemplates = (templates: readonly HcTemplate[]): void => {
    templateCommands.clear();
    for (const template of templates) {
      if (template.error !== null) continue;
      const name = template.name.trim();
      if (name.length === 0) continue;
      templateCommands.set(name, typeof template.command === "string" ? template.command : "");
    }
    templatesLoaded = true;
  };
  if (options.templates !== undefined) {
    rememberTemplates(options.templates);
    if (catalog === undefined) catalog = HcCatalog.fromTemplates(options.templates);
  }

  async function ensureCatalogAndCommands(): Promise<HcCatalog> {
    if (catalog !== undefined && templatesLoaded) return catalog;
    const templates = await port.templatesList();
    rememberTemplates(templates);
    if (catalog === undefined) catalog = HcCatalog.fromTemplates(templates);
    return catalog;
  }

  async function trustedCommandFor(
    request: WorkerAttemptIdentity,
  ): Promise<{ readonly ok: true; readonly command: string; readonly template: string } | { readonly ok: false; readonly reason: string }> {
    const template = hcTemplateOfTarget(request.target);
    if (template === undefined) {
      return { ok: false, reason: "hc worker target must be a canonical hc/<template>" };
    }
    try {
      await ensureCatalogAndCommands();
    } catch {
      return { ok: false, reason: "hc template catalog is unavailable for command verification" };
    }
    const command = templateCommands.get(template);
    if (command === undefined || command.length === 0 || command.trim().length === 0) {
      return { ok: false, reason: "hc template command is not available for verification" };
    }
    return { ok: true, command, template };
  }

  const preparedKeys = new Map<string, true>();

  function rememberPrepared(request: WorkerAttemptIdentity): void {
    const key = prepareKeyOf(request);
    preparedKeys.delete(key);
    while (preparedKeys.size >= 64) {
      const oldest = preparedKeys.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      preparedKeys.delete(oldest);
    }
    preparedKeys.set(key, true);
  }

  function refusalFor(
    request: WorkerAttemptIdentity,
    invalid: string,
  ): Extract<WorkerLaunchResult, { readonly status: "failed" }> {
    if (request.requireCostCap && capabilities.metering !== "cost") {
      return {
        status: "failed",
        failure: { code: "resource_limit_unavailable", message: invalid },
        confirmed: true,
        retryable: false,
      };
    }
    if (!capabilities.accessModes.includes(request.workerWriteMode)) {
      return {
        status: "failed",
        failure: { code: "write_mode_unsupported", message: invalid },
        confirmed: true,
        retryable: false,
      };
    }
    return {
      status: "failed",
      failure: { code: "invalid_request", message: invalid },
      confirmed: true,
      retryable: false,
    };
  }

  async function checkProtocol(): Promise<
    | { readonly status: "ok" }
    | {
        readonly status: "failed";
        readonly result: Extract<WorkerLaunchResult, { readonly status: "failed" }>;
      }
    | { readonly status: "uncertain"; readonly reason: string }
  > {
    try {
      const hello = await port.hello();
      if (hello.generation !== HC_PROTOCOL_GENERATION) {
        return {
          status: "failed",
          result: {
            status: "failed",
            failure: {
              code: "version_incompatible",
              message: "hc core speaks an incompatible protocol generation",
            },
            confirmed: true,
            retryable: false,
          },
        };
      }
      return { status: "ok" };
    } catch (error) {
      if (isTransportFailure(error)) {
        return { status: "uncertain", reason: "hc core is unreachable during protocol check" };
      }
      const kind = hcKindErrorOf(error);
      if (kind !== undefined) {
        if (
          kind.kind === "hc_missing" ||
          kind.kind === "incompatible" ||
          kind.kind === "unsupported_generation" ||
          kind.kind === "needs_update" ||
          kind.kind === "unavailable"
        ) {
          return {
            status: "failed",
            result: {
              status: "failed",
              failure: {
                code: "version_incompatible",
                message: "hc core is unavailable or incompatible",
              },
              confirmed: true,
              retryable: false,
            },
          };
        }
      }
      return { status: "uncertain", reason: "hc protocol check did not complete safely" };
    }
  }

  const adapter: WorkerAttemptAdapter = {
    executor: "hc",
    capabilities,
    ...(routingIdentity === null ? {} : { routingIdentity }),

    async adopt(request: WorkerAttemptIdentity): Promise<WorkerAdoptionResult> {
      const invalid = validateFrozenLaunch(request, capabilities);
      if (invalid !== null) return { status: "uncertain", reason: invalid };
      const protocol = await checkProtocol();
      if (protocol.status !== "ok") {
        return { status: "uncertain", reason: "hc protocol check did not prove a safe adoption scan" };
      }
      const trusted = await trustedCommandFor(request);
      if (!trusted.ok) return { status: "uncertain", reason: trusted.reason };
      const launchLabel = request.labels[WORKER_LABELS.launch];
      if (typeof launchLabel !== "string") return { status: "uncertain", reason: "hc launch label is missing" };
      let matches: HcTerminal[];
      try {
        matches = await port.listTerminals({
          all: true,
          labels: { [WORKER_LABELS.launch]: launchLabel },
        });
      } catch (error) {
        if (isTransportFailure(error)) {
          return { status: "uncertain", reason: "hc label scan is unreachable; absence is not proved" };
        }
        if (hcKindErrorOf(error) !== undefined) {
          return { status: "uncertain", reason: "hc label scan was refused; absence is not proved" };
        }
        return { status: "uncertain", reason: "hc label scan did not complete safely" };
      }
      const labelled = matches.filter((terminal) => terminal.labels[WORKER_LABELS.launch] === launchLabel);
      if (labelled.length === 0) return { status: "absent" };
      if (labelled.length > 1) {
        return { status: "uncertain", reason: "multiple hc terminals match the frozen launch labels" };
      }
      const matched = terminalMatches(request, labelled[0] as HcTerminal, trusted.command);
      if (!matched.ok) return { status: "mismatch", reason: matched.reason };
      return { status: "found", handle: matched.handle };
    },

    async prepare(request: WorkerAttemptIdentity): Promise<WorkerPrepareResult> {
      const invalid = validateFrozenLaunch(request, capabilities);
      if (invalid !== null) {
        const refusal = refusalFor(request, invalid);
        return {
          status: "failed",
          failure: refusal.failure,
          confirmed: refusal.confirmed,
          retryable: refusal.retryable,
        };
      }
      const protocol = await checkProtocol();
      if (protocol.status === "failed") {
        return {
          status: "failed",
          failure: protocol.result.failure,
          confirmed: protocol.result.confirmed,
          retryable: protocol.result.retryable,
        };
      }
      if (protocol.status === "uncertain") return { status: "uncertain", reason: protocol.reason };
      let targetCatalog: HcCatalog | undefined;
      try {
        targetCatalog = await ensureCatalogAndCommands();
      } catch {
        return { status: "uncertain", reason: "hc template catalog is unavailable before launch" };
      }
      if (!targetCatalog.has(request.target)) {
        return {
          status: "failed",
          failure: { code: "operation_failed", message: "hc template is not offered by the core" },
          confirmed: true,
          retryable: false,
        };
      }
      const trusted = await trustedCommandFor(request);
      if (!trusted.ok) {
        return {
          status: "failed",
          failure: { code: "operation_failed", message: trusted.reason },
          confirmed: true,
          retryable: false,
        };
      }
      rememberPrepared(request);
      return { status: "ready" };
    },

    async launch(request: WorkerAttemptIdentity): Promise<WorkerLaunchResult> {
      const invalid = validateFrozenLaunch(request, capabilities);
      if (invalid !== null) return refusalFor(request, invalid);
      const key = prepareKeyOf(request);
      if (!preparedKeys.has(key)) {
        return {
          status: "failed",
          failure: {
            code: "invalid_run_state",
            message: "hc launch requires preparation before the launch crossing",
          },
          confirmed: true,
          retryable: false,
        };
      }
      preparedKeys.delete(key);
      const template = hcTemplateOfTarget(request.target) as string;
      const prompt = launchPromptOf(request) as string;
      const trustedCommand = templateCommands.get(template);
      if (trustedCommand === undefined || trustedCommand.length === 0 || trustedCommand.trim().length === 0) {
        return { status: "uncertain", reason: "hc template command is not available for verification" };
      }
      try {
        const terminal = await port.runTerminal({
          argv: [template, prompt],
          cwd: request.projectRoot,
          name: request.name,
          labels: { ...request.labels },
        });
        const matched = terminalMatches(request, terminal, trustedCommand);
        if (!matched.ok) {
          return { status: "uncertain", reason: matched.reason };
        }
        return { status: "launched", handle: matched.handle };
      } catch (error) {
        if (isTransportFailure(error)) {
          return { status: "uncertain", reason: "hc launch reply was lost; adoption is required" };
        }
        const kind = hcKindErrorOf(error);
        if (kind !== undefined) {
          switch (kind.kind) {
            case "name_taken": {
              const adopted = await adapter.adopt(request);
              if (adopted.status === "found") return { status: "launched", handle: adopted.handle };
              return {
                status: "uncertain",
                reason: "hc terminal name is taken and no unique verified label match exists",
              };
            }
            case "hc_missing":
            case "incompatible":
            case "unsupported_generation":
            case "needs_update":
            case "unavailable":
              return {
                status: "failed",
                failure: {
                  code: "version_incompatible",
                  message: "hc core is unavailable or incompatible",
                },
                confirmed: true,
                retryable: false,
              };
            case "machine_unknown":
              return {
                status: "uncertain",
                reason: "hc machine is unknown; launch outcome cannot be verified",
              };
            case "invalid_params":
              return {
                status: "failed",
                failure: { code: "operation_failed", message: "hc worker launch parameters were refused" },
                confirmed: true,
                retryable: true,
              };
            case "not_found":
              return {
                status: "failed",
                failure: { code: "operation_failed", message: "hc worker target or terminal was not found" },
                confirmed: true,
                retryable: true,
              };
            default:
              // Missing/unfamiliar kinds normalize to `unknown`, and the remaining kinds can be
              // reported after a terminal exists. Never record such a launch as impossible; the
              // driver must verify adoption by labels or suspend as `launch_uncertain`.
              return {
                status: "uncertain",
                reason: "hc launch outcome is uncertain after an unrecognized or ambiguous error",
              };
          }
        }
        return { status: "uncertain", reason: "hc launch did not complete safely" };
      }
    },

    async status(
      request: WorkerAttemptIdentity,
      handle: WorkerHandle,
    ): Promise<WorkerStatusResult> {
      const invalid = validateFrozenLaunch(request, capabilities);
      if (invalid !== null) return { status: "uncertain", reason: invalid };
      const trusted = await trustedCommandFor(request);
      if (!trusted.ok) return { status: "uncertain", reason: trusted.reason };
      let terminal: HcTerminal;
      try {
        terminal = await port.getTerminal(handle.address);
      } catch (error) {
        if (isTransportFailure(error)) {
          return { status: "uncertain", reason: "hc terminal status is unreachable" };
        }
        const kind = hcKindErrorOf(error);
        if (kind !== undefined && (kind.kind === "not_found" || kind.kind === "machine_unknown")) {
          return { status: "uncertain", reason: "hc terminal disappeared; identity cannot be verified" };
        }
        return { status: "uncertain", reason: "hc terminal status was refused" };
      }
      const matched = terminalMatches(request, terminal, trusted.command);
      if (!matched.ok) return { status: "uncertain", reason: matched.reason };
      const protocolState = terminal.status?.state ?? null;
      if (protocolState === "error") {
        return {
          status: "terminal",
          exitCode: terminal.exit_code,
          signal: terminal.signal,
          reason: terminal.reason,
          protocolState,
          ok: false,
        };
      }
      if (terminal.state !== "finished") {
        const detail =
          protocolState === "blocked" && terminal.status?.msg
            ? `blocked: ${String(terminal.status.msg).slice(0, 200)}`
            : undefined;
        return {
          status: "running",
          ...(protocolState === null ? {} : { protocolState }),
          ...(detail === undefined ? {} : { detail }),
        };
      }
      return {
        status: "terminal",
        exitCode: terminal.exit_code,
        signal: terminal.signal,
        reason: terminal.reason,
        protocolState,
        ok: statusOk(terminal),
      };
    },

    async result(
      request: WorkerAttemptIdentity,
      handle: WorkerHandle,
    ): Promise<WorkerAttemptOutcome> {
      const invalid = validateFrozenLaunch(request, capabilities);
      if (invalid !== null) {
        return outcomeFailure("invalid_output", invalid, false, true);
      }
      let read: HcReadResult;
      try {
        read = await port.readTerminal(handle.address, { lines: readLines });
      } catch (error) {
        if (isTransportFailure(error)) {
          return outcomeFailure("operation_failed", "hc result read is unreachable", false, false);
        }
        return outcomeFailure("operation_failed", "hc result read was refused", false, false);
      }
      if (read.complete === false) {
        return outcomeFailure(
          "invalid_output",
          "hc output window is incomplete; a single bounded result cannot be proven",
          true,
          true,
        );
      }
      // `complete: true` only certifies the requested window, never the full transcript. The
      // framed result parser independently verifies the complete bounded block and rejects any
      // discarded prefix, truncation, ambiguity or trailing text.
      const session = sessionSendOf(request);
      if (session !== null) {
        try {
          const parsed = parseBoundedSessionResult(read.text, request.schema, request.limits);
          if (parsed.kind === "session_lost") {
            return {
              status: "failed",
              failure: {
                code: "session_lost",
                message: "the worker session is no longer available",
              },
              confirmed: true,
              retryable: false,
            };
          }
          return {
            status: "settled",
            value: parsed.value,
            sessionResumeId: parsed.sessionResumeId,
          };
        } catch (error) {
          if (isArgosV2Error(error) && error.code === "invalid_output") {
            return outcomeFailure("invalid_output", error.message, true, true);
          }
          return outcomeFailure("invalid_output", "hc worker session result is invalid", true, true);
        }
      }
      try {
        const value: JsonValue = parseBoundedStructuredResult(read.text, request.schema, request.limits);
        return { status: "settled", value };
      } catch (error) {
        if (isArgosV2Error(error) && error.code === "invalid_output") {
          return outcomeFailure("invalid_output", error.message, true, true);
        }
        return outcomeFailure("invalid_output", "hc worker result is invalid", true, true);
      }
    },

    async cleanup(
      request: WorkerAttemptIdentity,
      handle: WorkerHandle,
      context?: WorkerCleanupContext,
    ): Promise<WorkerCleanupResult> {
      const invalid = validateFrozenLaunch(request, capabilities);
      if (invalid !== null) return { status: "unresolved", reason: invalid };
      const removed = isRecord(handle) && typeof handle.address === "string" ? handle.address : "";
      if (removed.length === 0) return { status: "unresolved", reason: "hc handle address is missing" };
      const trusted = await trustedCommandFor(request);
      if (!trusted.ok) return { status: "unresolved", reason: trusted.reason };

      const readTerminal = async (): Promise<
        | { readonly ok: true; readonly terminal: HcTerminal }
        | { readonly ok: false; readonly kind: "missing" }
        | { readonly ok: false; readonly kind: "unresolved"; readonly reason: string }
      > => {
        try {
          return { ok: true, terminal: await port.getTerminal(removed) };
        } catch (error) {
          if (isTransportFailure(error)) {
            return { ok: false, kind: "unresolved", reason: "hc cleanup could not inspect the terminal" };
          }
          const kind = hcKindErrorOf(error);
          if (kind !== undefined && kind.kind === "not_found") {
            return { ok: false, kind: "missing" };
          }
          if (kind !== undefined && kind.kind === "machine_unknown") {
            return {
              ok: false,
              kind: "unresolved",
              reason: "hc machine is unknown; terminal absence is not proved",
            };
          }
          return { ok: false, kind: "unresolved", reason: "hc cleanup inspection was refused" };
        }
      };

      const missingResult = (): WorkerCleanupResult =>
        context?.stopVerified === true
          ? { status: "cleaned" }
          : { status: "unresolved", reason: "hc terminal record is missing; absence does not prove the worker stopped" };

      let terminal: HcTerminal;
      {
        const inspected = await readTerminal();
        if (!inspected.ok) {
          return inspected.kind === "missing" ? missingResult() : { status: "unresolved", reason: inspected.reason };
        }
        terminal = inspected.terminal;
      }
      const matched = terminalMatches(request, terminal, trusted.command);
      if (!matched.ok) {
        return {
          status: "unresolved",
          reason: `hc cleanup refused a terminal whose identity does not match the frozen launch: ${matched.reason}`,
        };
      }

      if (terminal.state === "live") {
        let killRefused: WorkerCleanupResult | undefined;
        try {
          await port.killTerminal(removed);
        } catch (error) {
          if (isTransportFailure(error)) {
            return { status: "unresolved", reason: "hc live terminal kill reply was lost; exit is not verified" };
          }
          const kind = hcKindErrorOf(error);
          if (kind !== undefined && kind.kind === "not_found") {
            killRefused = missingResult();
          } else if (kind === undefined || kind.kind !== "finished") {
            killRefused = { status: "unresolved", reason: "hc live terminal kill was refused" };
          }
        }
        if (killRefused !== undefined) return killRefused;
        // A kill reply alone never proves exit: re-read the terminal and require finished state.
        const confirmed = await readTerminal();
        if (!confirmed.ok) {
          return confirmed.kind === "missing"
            ? missingResult()
            : { status: "unresolved", reason: "hc exit could not be verified after kill" };
        }
        const matchedAfter = terminalMatches(request, confirmed.terminal, trusted.command);
        if (!matchedAfter.ok) {
          return {
            status: "unresolved",
            reason: `hc cleanup refused a terminal whose identity changed after kill: ${matchedAfter.reason}`,
          };
        }
        if (confirmed.terminal.state !== "finished") {
          return {
            status: "unresolved",
            reason: "hc terminal is still live after kill; exit is not verified",
          };
        }
      }

      // Positive stop evidence exists for this frozen terminal. Record it durably (when the
      // caller supplies the durable context) before destructive removal discards the record.
      if (context !== undefined) {
        try {
          await context.recordStopVerified();
        } catch {
          return { status: "unresolved", reason: "hc verified stop could not be durably recorded" };
        }
      }

      try {
        const result = await port.removeTerminal(removed);
        return {
          status: "cleaned",
          ...(typeof result.removed === "string" && result.removed.length > 0 ? { removed: result.removed } : {}),
        };
      } catch (error) {
        if (isTransportFailure(error)) {
          return { status: "unresolved", reason: "hc terminal removal reply was lost" };
        }
        const kind = hcKindErrorOf(error);
        if (kind !== undefined && kind.kind === "not_found") {
          return { status: "cleaned" };
        }
        if (kind !== undefined && kind.kind === "live") {
          return { status: "unresolved", reason: "hc terminal is still live and could not be removed" };
        }
        return { status: "unresolved", reason: "hc terminal removal was refused" };
      }
    },
  };
  return adapter;
}
