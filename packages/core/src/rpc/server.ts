/**
 * `argos serve`'s HTTP surface (FR26, FR27, Phase 8).
 *
 * - **Loopback only** (D2): the listener binds `127.0.0.1`; there is no discovery protocol in v1,
 *   the CLI and plugin read `ARGOS_PORT` and `$ARGOS_HOME/token`.
 * - **Token on every request** (FR27): the first `serve` writes a 32-byte hex token with mode
 *   `0600`; every route compares `Authorization: Bearer <token>` in constant time and answers 401
 *   otherwise. The token is never logged.
 * - **One writer** (FR2/FR4): this module is imported only by `argos serve`, which owns the
 *   `ArgosHost`. The server never opens storage itself; it reads the host's mirrored documents.
 * - **SSE is event-driven** (FR26): `GET /events` sends one `snapshot` frame and then one `run`
 *   frame per changed run, pushed from `ArgosHost.observeRuns` (a commit observer). There is no
 *   database polling; only a `: ping` heartbeat runs on a timer.
 *
 * `rpc/index.ts` deliberately does not import this module: `@thaodangspace/argos-core/rpc` stays free of durable
 * imports for the CLI/plugin, while `@thaodangspace/argos-core/rpc/server` is the serve-only subpath.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { join, resolve } from "node:path";

import { z } from "zod";

import { ArgosError, isArgosError } from "../errors.js";
import type { IsolationIR } from "../playbook/ir.js";
import { argosHome, ensureHome, tokenPath, ARGOS_TOKEN_MODE } from "../paths.js";
import { ModelCatalog } from "../paseo/model-catalog.js";
import type { ProviderCatalog } from "../paseo/port.js";
import { ArgosHost, type ArgosHostOptions } from "../durable/host.js";
import { resolveRunRequest, validateRunCwd } from "../durable/run-request.js";
import {
  ARGOS_RPC_VERSION,
  ARGOS_SCHEMA_VERSION,
  CancelRunResponseSchema,
  DbPurgeRequestSchema,
  DbPurgeResponseSchema,
  DbStatsSchema,
  DbVacuumResponseSchema,
  RemoveRunResponseSchema,
  RemoveWorktreeRequestSchema,
  RemoveWorktreeResponseSchema,
  GcWorktreesRequestSchema,
  GcWorktreesResponseSchema,
  DecideGateRequestSchema,
  InboxListResponseSchema,
  ItemDetailSchema,
  ItemExplainResponseSchema,
  ItemHistoryResponseSchema,
  ItemListQuerySchema,
  ItemListResponseSchema,
  ItemRecheckRequestSchema,
  ItemRecheckResponseSchema,
  DEFAULT_ARGOS_PORT,
  GateDecisionResponseSchema,
  ForkRequestSchema,
  PlaybookFileResponseSchema,
  PlaybookListResponseSchema,
  PlaybookSaveRequestSchema,
  PlaybookSaveResponseSchema,
  PlaybookValidateRequestSchema,
  PlaybookVerdictSchema,
  RetryRequestSchema,
  RunDetailSchema,
  RunListResponseSchema,
  ScheduleCreateRequestSchema,
  ScheduleDetailSchema,
  ScheduleEditRequestSchema,
  ScheduleListResponseSchema,
  ScheduleRemoveResponseSchema,
  ScheduleRunRequestSchema,
  ScheduleSummarySchema,
  SSE_RUN_EVENT,
  SSE_SNAPSHOT_EVENT,
  StartRunRequestSchema,
  StartRunResponseSchema,
  normalizeExecutorId,
  statusForCode,
  type ErrorResponse,
  type PaseoInfo,
  type ProviderInfo,
  type RunDetail,
  type RunSummary,
  type ScheduleDetail,
  type ScheduleSummary,
  type ServerInfo,
} from "./contracts.js";
import {
  isActiveRun,
  toRunDetail,
  toRunSummary,
  toScheduleDetail,
  toScheduleSummary,
  type GateDocumentView,
} from "./summary.js";
import {
  toInboxEntryView,
  toItemDetail,
  toItemExplain,
  toItemHistory,
  toItemRecheck,
} from "./items.js";
import { cookieAuthAllowed, createUiSession } from "./session.js";
import {
  listPlaybooks,
  readPlaybookFile,
  toPlaybookIssues,
  validatePlaybookBuffer,
  writePlaybookFile,
} from "./playbooks.js";
import { isUiAttempt, isUiPath, resolveUiFile, serveUiFile, UI_BASE } from "./ui.js";

// `@thaodangspace/argos-core/rpc/server` re-exports the one storage owner so the CLI's `serve` command can open it
// without importing `@thaodangspace/argos-core/durable` anywhere in the CLI source (Phase 8 import-graph rule).
export { ArgosHost };
export type { ArgosHostOptions };

/** A 32-byte bearer token, hex encoded (FR27). */
const TOKEN_BYTES = 32;
const DEFAULT_HEARTBEAT_MS = 15_000;
const DEFAULT_MAX_BODY_BYTES = 1_048_576;
const PROVIDER_PROBE_TIMEOUT_MS = 2_000;

// ------------------------------------------------------------------ token

/**
 * Read `$ARGOS_HOME/token`, creating it (`0600`, 32 random bytes) on first use. Only
 * `argos serve` calls this; clients read the file and never create it.
 */
export function ensureToken(home: string = argosHome()): string {
  ensureHome(home);
  const file = tokenPath(home);
  try {
    const existing = readFileSync(file, "utf8").trim();
    if (existing.length >= TOKEN_BYTES * 2) {
      chmodSync(file, ARGOS_TOKEN_MODE);
      return existing;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const token = randomBytes(TOKEN_BYTES).toString("hex");
  writeFileSync(file, `${token}\n`, { mode: ARGOS_TOKEN_MODE });
  chmodSync(file, ARGOS_TOKEN_MODE);
  return token;
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/** Constant-time token compare (both sides hashed, so length is not observable either). */
function tokenMatches(presented: string, expected: string): boolean {
  return timingSafeEqual(digest(presented), digest(expected));
}

// ------------------------------------------------------------------ options

/** Provider/Paseo probe for `GET /info`; wired by `argos serve`, stubbed in tests. */
export interface PaseoProbe {
  readonly url?: string;
  readonly mode?: "live" | "fake";
  snapshot(): Promise<ProviderCatalog>;
}

export interface CreateRpcServerOptions {
  readonly host: ArgosHost;
  /** Default `ARGOS_PORT` / 7676; `0` picks a free port (tests) and is reported back. */
  readonly port?: number;
  /** Bearer token; default {@link ensureToken}. */
  readonly token?: string;
  /** `$ARGOS_HOME`; default the host's home, then `argosHome()`. */
  readonly home?: string;
  /** Allowed browser origin(s); no CORS headers when omitted. */
  readonly cors?: string | readonly string[];
  /** Default `cwd` for `POST /runs` when the body omits one. */
  readonly cwd?: string;
  /**
   * Spec FR1: serve the built UI (`packages/web/build`) under `/ui` on this same origin. Omitted,
   * empty, or missing `index.html` keeps the server API-only, exactly as before.
   */
  readonly ui?: { readonly dir: string };
  readonly paseo?: PaseoProbe;
  /** SSE `: ping` interval; default 15 s. */
  readonly heartbeatMs?: number;
  /** Request body cap; default 1 MiB. */
  readonly maxBodyBytes?: number;
  /** Diagnostic log sink (never receives the token); default silent. */
  readonly log?: (message: string) => void;
}

export interface RpcServer {
  readonly server: Server;
  readonly port: number;
  readonly token: string;
  readonly url: string;
  readonly host: ArgosHost;
  /** Stop accepting, close every SSE stream, and release the listening socket. Idempotent. */
  close(): Promise<void>;
}

// ------------------------------------------------------------------ helpers

function defaultPort(): number {
  const raw = process.env["ARGOS_PORT"];
  const parsed = raw === undefined ? Number.NaN : Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_ARGOS_PORT;
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${what} did not answer within ${ms} ms`));
    }, ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sendJson(
  res: ServerResponse,
  status: number,
  value: unknown,
  extraHeaders: Readonly<Record<string, string>> = {},
): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body).toString(),
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

function sendError(res: ServerResponse, error: unknown, log: (message: string) => void): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  if (error instanceof z.ZodError) {
    const issues = error.issues.map((issue) => ({
      path: issue.path.map((part) => String(part)).join("."),
      message: issue.message,
    }));
    sendJson(res, 400, {
      error: {
        code: "invalid_request",
        message: `invalid request: ${issues.map((issue) => `${issue.path || "(body)"}: ${issue.message}`).join("; ")}`,
        details: { issues },
      },
    } satisfies ErrorResponse);
    return;
  }
  if (isArgosError(error)) {
    const details: Record<string, unknown> = {};
    if (error.file !== undefined) details["file"] = error.file;
    if (error.stepId !== undefined) details["stepId"] = error.stepId;
    // Editor FR8/FR10: the per-issue list an invalid buffer carries, and the reason a save lost
    // its precondition, so the browser can pick a panel without parsing a message.
    const issues = toPlaybookIssues(error.issues);
    if (issues.length > 0) details["issues"] = issues;
    if (error.reason !== undefined) details["reason"] = error.reason;
    sendJson(res, statusForCode(error.code), {
      error: {
        code: error.code,
        message: error.message,
        ...(Object.keys(details).length === 0 ? {} : { details }),
      },
    } satisfies ErrorResponse);
    return;
  }
  log(`[argos] internal error: ${errorMessage(error)}`);
  sendJson(res, 500, {
    error: { code: "internal_error", message: errorMessage(error) },
  } satisfies ErrorResponse);
}

async function readJson(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > maxBytes) {
      throw new ArgosError("invalid_request", `request body exceeds ${maxBytes} bytes`);
    }
    chunks.push(buffer);
  }
  if (chunks.length === 0) return undefined;
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (text === "") return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ArgosError("invalid_request", "request body is not valid JSON");
  }
}

function sortSummaries(runs: readonly RunSummary[]): RunSummary[] {
  return [...runs].sort(
    (left, right) => right.createdAt - left.createdAt || (left.id < right.id ? -1 : 1),
  );
}

/**
 * `<n>(s|m|h|d)` → milliseconds (FR4.5). The request schema already rejected every other shape, so
 * this only translates; the plan keeps the conversion next to the route instead of in the contract.
 */
function parseOlderThan(value: string): number {
  const match = /^([0-9]+)([smhd])$/.exec(value.trim());
  if (match === null) {
    throw new ArgosError(
      "invalid_request",
      `olderThan ${JSON.stringify(value)} is not a duration like 30m, 24h, or 7d`,
    );
  }
  const amount = Number.parseInt(match[1] ?? "0", 10);
  const factors: Readonly<Record<string, number>> = {
    s: 1_000,
    m: 60_000,
    h: 3_600_000,
    d: 86_400_000,
  };
  return amount * (factors[match[2] ?? "s"] ?? 1_000);
}

function providerInfos(catalog: ProviderCatalog): ProviderInfo[] {
  return ModelCatalog.fromSnapshot(catalog).snapshot().providers.map((provider) => ({
    provider: provider.provider,
    enabled: provider.enabled,
    models: [...provider.models],
    ...(provider.error === undefined ? {} : { error: provider.error }),
  }));
}

interface GateDocumentWire {
  readonly status: "pending" | "decided";
  readonly decision?: string | null | undefined;
  readonly comment?: string | null | undefined;
  readonly decidedBy?: string | null | undefined;
  readonly decidedVia?: string | null | undefined;
  readonly decidedAt?: number | null | undefined;
}

function gateDocumentWire(doc: GateDocumentView): GateDocumentWire {
  return {
    status: doc.status,
    decision: doc.decision,
    comment: doc.comment,
    decidedBy: doc.decidedBy,
    decidedVia: doc.decidedVia,
    decidedAt: doc.decidedAt,
  };
}

// ------------------------------------------------------------------ SSE connection

interface SseConnection {
  push(runId: string): void;
  close(): void;
}

// ------------------------------------------------------------------ server

/**
 * Open the loopback RPC server. Async only because `listen` is: the token is ensured (unless
 * injected), the observer is attached, and the actual port is reported back for `--port 0`.
 */
export async function createRpcServer(options: CreateRpcServerOptions): Promise<RpcServer> {
  const log = options.log ?? (() => undefined);
  const home = options.home ?? options.host.home ?? argosHome();
  const token = options.token ?? ensureToken(home);
  const cors = options.cors;
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const startedAt = Date.now();
  const sseClients = new Set<SseConnection>();

  // Spec FR1/FR3: the UI directory and the per-process browser session. A configured directory
  // without `index.html` is a warning, never a startup failure: `argos serve` keeps working API-only.
  const uiDir = options.ui?.dir === undefined ? undefined : resolve(options.ui.dir);
  const uiEnabled = uiDir !== undefined && existsSync(join(uiDir, "index.html"));
  if (uiDir !== undefined && !uiEnabled) {
    log(`[argos] ui disabled: no index.html in ${uiDir}`);
  }
  const uiSession = createUiSession();

  const corsHeaders = (origin: string | undefined): Record<string, string> => {
    if (cors === undefined) return {};
    const allowed =
      typeof cors === "string"
        ? cors
        : cors.find((candidate) => candidate === origin) ?? cors[0] ?? "";
    if (allowed === "") return {};
    return {
      "access-control-allow-origin": allowed === "*" ? "*" : (origin ?? allowed),
      "access-control-allow-headers": "authorization, content-type, accept",
      "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
      vary: "origin",
    };
  };

  const serverInfo = async (port: number): Promise<ServerInfo> => {
    let paseo: PaseoInfo = {
      reachable: false,
      ...(options.paseo?.url === undefined ? {} : { url: options.paseo.url }),
      ...(options.paseo?.mode === undefined ? {} : { mode: options.paseo.mode }),
      ...(options.paseo === undefined ? { error: "no Paseo port configured" } : {}),
    };
    let providers: ProviderInfo[] = [];
    if (options.paseo !== undefined) {
      try {
        const catalog = await withTimeout(
          options.paseo.snapshot(),
          PROVIDER_PROBE_TIMEOUT_MS,
          "the Paseo daemon",
        );
        providers = providerInfos(catalog);
        paseo = { ...paseo, reachable: true };
      } catch (error) {
        paseo = { ...paseo, reachable: false, error: errorMessage(error) };
      }
    } else if (options.host.modelCatalog?.snapshot !== undefined) {
      providers = options.host.modelCatalog.snapshot().providers.map((provider) => ({
        provider: provider.provider,
        enabled: provider.enabled,
        models: [...provider.models],
        ...(provider.error === undefined ? {} : { error: provider.error }),
      }));
    }
    const docs = await options.host.listRuns();
    const summaries = docs.map((doc) => toRunSummary(doc));
    return {
      name: "argos",
      rpcVersion: ARGOS_RPC_VERSION,
      schemaVersion: ARGOS_SCHEMA_VERSION,
      pid: process.pid,
      port,
      home,
      node: process.versions.node,
      startedAt,
      uptimeMs: Date.now() - startedAt,
      paseo,
      providers,
      // FR9: the registry, from the host's own view (so `--default-executor`, the registered set,
      // and any injected descriptor are what the operator reads). Read-only and synchronous.
      executors: [...options.host.executors],
      pendingGates: summaries.flatMap((run) =>
        run.gates.filter((gate) => gate.status === "pending"),
      ),
      runs: {
        total: summaries.length,
        active: docs.filter((doc) => isActiveRun(doc.record)).length,
      },
    };
  };

  const currentPort = (): number => {
    const address = server.address();
    return typeof address === "object" && address !== null ? address.port : port;
  };

  const serveEvents = async (
    req: IncomingMessage,
    res: ServerResponse,
    extra: Record<string, string>,
  ): Promise<void> => {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      ...extra,
    });
    let closed = false;
    let ready = false;
    let flushTimer: NodeJS.Timeout | undefined;
    const queued = new Set<string>();

    const write = (chunk: string): void => {
      if (closed || !ready) return;
      res.write(chunk);
    };

    const flush = async (): Promise<void> => {
      if (closed || !ready || queued.size === 0) return;
      const ids = [...queued];
      queued.clear();
      for (const runId of ids) {
        const doc = await options.host.getRun(runId);
        if (doc === undefined || closed) continue;
        write(`event: ${SSE_RUN_EVENT}\ndata: ${JSON.stringify(toRunSummary(doc))}\n\n`);
      }
    };

    const heartbeat = setInterval(() => {
      write(": ping\n\n");
    }, heartbeatMs);
    heartbeat.unref?.();

    const connection: SseConnection = {
      push(runId: string): void {
        if (closed) return;
        queued.add(runId);
        if (flushTimer !== undefined) return;
        flushTimer = setTimeout(() => {
          flushTimer = undefined;
          void flush();
        }, 0);
        flushTimer.unref?.();
      },
      close(): void {
        if (closed) return;
        closed = true;
        if (flushTimer !== undefined) clearTimeout(flushTimer);
        clearInterval(heartbeat);
        res.end();
      },
    };
    // Attach before the snapshot read: a commit landing while `listRuns` runs must not be lost.
    sseClients.add(connection);

    const cleanup = (): void => {
      connection.close();
      sseClients.delete(connection);
    };
    req.on("close", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);

    const runs = await options.host.listRuns();
    if (closed) return;
    // The snapshot is the first frame; frames queued during the read flush right after it.
    res.write(
      `event: ${SSE_SNAPSHOT_EVENT}\ndata: ${JSON.stringify({
        runs: sortSummaries(runs.map((doc) => toRunSummary(doc))),
      })}\n\n`,
    );
    ready = true;
    void flush();
  };

  /**
   * The schedule routes (FR10.1). Called from `handle` **before** the `/runs` guard, which is the
   * one place the router answers 404 for an unknown prefix: `/schedules/...` therefore never falls
   * through to the run routes, and `/runs` behavior is untouched.
   *
   * Status codes follow the plan: a create and a run-now are 201 (they created something); every
   * other success is 200. Bodies are strict zod schemas, so an unknown key is a 400, and a refusal
   * is always a stable code the caller matches on (`schedule_unknown`, `schedule_exists`,
   * `run_active`, …) — never prose.
   */
  const handleSchedules = async (
    req: IncomingMessage,
    res: ServerResponse,
    segments: readonly string[],
    extra: Record<string, string>,
  ): Promise<void> => {
    const method = req.method;

    // GET /schedules | POST /schedules
    if (segments.length === 1) {
      if (method === "GET") {
        // The host sorts by id (FR10.1); the route only projects.
        const docs = await options.host.listSchedules();
        sendJson(
          res,
          200,
          ScheduleListResponseSchema.parse({ schedules: docs.map(toScheduleSummary) }),
          extra,
        );
        return;
      }
      if (method !== "POST") {
        sendJson(res, 405, { error: { code: "method_not_allowed", message: "GET or POST" } }, extra);
        return;
      }
      const body = ScheduleCreateRequestSchema.parse(await readJson(req, maxBodyBytes));
      const doc = await options.host.addSchedule({
        ...(body.id === undefined ? {} : { id: body.id }),
        // FR10.1: the wire names the playbook `playbook`; the host's field is `playbookId`.
        playbookId: body.playbook,
        cwd: body.cwd,
        ...(body.inputs === undefined ? {} : { inputs: body.inputs }),
        ...(body.isolation === undefined ? {} : { isolation: body.isolation }),
        ...(body.executor === undefined ? {} : { executor: body.executor }),
        cron: body.cron,
        ...(body.tz === undefined ? {} : { tz: body.tz }),
        ...(body.overlap === undefined ? {} : { overlap: body.overlap }),
        ...(body.catchUp === undefined ? {} : { catchUp: body.catchUp }),
        ...(body.keep === undefined ? {} : { keep: body.keep }),
        ...(body.enabled === undefined ? {} : { enabled: body.enabled }),
      });
      const detail: ScheduleDetail = toScheduleDetail(doc);
      sendJson(res, 201, ScheduleDetailSchema.parse(detail), extra);
      return;
    }

    const id = decodeURIComponent(segments[1] ?? "");
    if (id === "") {
      sendJson(res, 404, { error: { code: "not_found", message: "missing schedule id" } }, extra);
      return;
    }

    // GET /schedules/:id | POST /schedules/:id (edit) | DELETE /schedules/:id
    if (segments.length === 2) {
      if (method === "GET") {
        const doc = await options.host.getSchedule(id);
        if (doc === undefined) {
          throw new ArgosError("schedule_unknown", `unknown schedule "${id}"`);
        }
        const detail: ScheduleDetail = toScheduleDetail(doc);
        sendJson(res, 200, ScheduleDetailSchema.parse(detail), extra);
        return;
      }
      if (method === "DELETE") {
        await options.host.removeSchedule(id);
        sendJson(res, 200, ScheduleRemoveResponseSchema.parse({ id, removed: true }), extra);
        return;
      }
      if (method !== "POST") {
        sendJson(
          res,
          405,
          { error: { code: "method_not_allowed", message: "GET, POST, or DELETE" } },
          extra,
        );
        return;
      }
      const body = ScheduleEditRequestSchema.parse(await readJson(req, maxBodyBytes));
      const doc = await options.host.editSchedule(id, {
        ...(body.cwd === undefined ? {} : { cwd: body.cwd }),
        ...(body.inputs === undefined ? {} : { inputs: body.inputs }),
        ...(body.isolation === undefined ? {} : { isolation: body.isolation }),
        ...(body.executor === undefined ? {} : { executor: body.executor }),
        ...(body.cron === undefined ? {} : { cron: body.cron }),
        ...(body.tz === undefined ? {} : { tz: body.tz }),
        ...(body.overlap === undefined ? {} : { overlap: body.overlap }),
        ...(body.catchUp === undefined ? {} : { catchUp: body.catchUp }),
        ...(body.keep === undefined ? {} : { keep: body.keep }),
      });
      const detail: ScheduleDetail = toScheduleDetail(doc);
      sendJson(res, 200, ScheduleDetailSchema.parse(detail), extra);
      return;
    }

    // POST /schedules/:id/pause | /resume | /run
    const action = segments[2] ?? "";
    if (segments.length === 3 && (action === "pause" || action === "resume" || action === "run")) {
      if (method !== "POST") {
        sendJson(res, 405, { error: { code: "method_not_allowed", message: "POST only" } }, extra);
        return;
      }
      if (action === "run") {
        // FR7.6: the body may be absent (an empty POST is a plain run now), so an empty object is
        // the parse input rather than a 400.
        const body = ScheduleRunRequestSchema.parse((await readJson(req, maxBodyBytes)) ?? {});
        const started = await options.host.runSchedule(
          id,
          body.clientRequestId === undefined ? {} : { clientRequestId: body.clientRequestId },
        );
        sendJson(res, 201, StartRunResponseSchema.parse(started), extra);
        return;
      }
      const doc =
        action === "pause"
          ? await options.host.pauseSchedule(id)
          : await options.host.resumeSchedule(id);
      const summary: ScheduleSummary = toScheduleSummary(doc);
      sendJson(res, 200, ScheduleSummarySchema.parse(summary), extra);
      return;
    }

    // Any other `/schedules/...` path (an unknown action, or a fourth segment).
    sendJson(res, 404, { error: { code: "not_found", message: "unknown route" } }, extra);
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    const extra = corsHeaders(origin);

    if (req.method === "OPTIONS") {
      res.writeHead(204, extra);
      res.end();
      return;
    }

    const url = new URL(req.url ?? "/", `http://127.0.0.1:${currentPort()}`);

    // Spec FR1/FR2: the UI shell and its assets are served before authentication. They are static
    // code with no run data, and the shell is what delivers the session cookie (FR3). Only `/ui/*`
    // is claimed here, so every API path keeps its existing auth and routing.
    if (uiEnabled && uiDir !== undefined && isUiAttempt(req)) {
      if (!isUiPath(url.pathname)) {
        // `/ui/../x` normalizes off the UI prefix. It is still a UI-shaped request, so answer 404
        // rather than letting it fall into the API's auth path.
        sendJson(res, 404, { error: { code: "not_found", message: "unknown route" } }, extra);
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendJson(res, 405, { error: { code: "method_not_allowed", message: "GET only" } }, extra);
        return;
      }
      const file = resolveUiFile(uiDir, url.pathname);
      if (file === undefined) {
        sendJson(res, 404, { error: { code: "not_found", message: "unknown route" } }, extra);
        return;
      }
      serveUiFile(req, res, { file, setCookie: uiSession.setCookie });
      return;
    }

    // A `/ui`-shaped request with the UI disabled is a 404, not an auth challenge: there is no UI
    // route to protect, and the operator's warning already explains why (spec FR1).
    if (!uiEnabled && isUiAttempt(req)) {
      sendJson(res, 404, { error: { code: "not_found", message: "unknown route" } }, extra);
      return;
    }

    // Spec FR1: one link to the UI from the root, only when it is actually enabled.
    if (uiEnabled && url.pathname === "/") {
      res.writeHead(302, { ...extra, location: `${UI_BASE}/` });
      res.end();
      return;
    }

    const header = req.headers.authorization;
    const presented = typeof header === "string" ? /^Bearer\s+(.+)$/i.exec(header)?.[1] : undefined;
    const bearerOk = presented !== undefined && tokenMatches(presented, token);
    const cookie = typeof req.headers.cookie === "string" ? req.headers.cookie : undefined;
    const cookieOk = !bearerOk && uiSession.matches(cookie) && cookieAuthAllowed(req);
    if (!bearerOk && !cookieOk) {
      sendJson(
        res,
        401,
        { error: { code: "unauthorized", message: "a valid bearer token is required" } },
        extra,
      );
      return;
    }

    const segments = url.pathname.split("/").filter((segment) => segment !== "");

    try {
      // GET /health
      if (segments.length === 1 && segments[0] === "health") {
        if (req.method !== "GET") {
          sendJson(res, 405, { error: { code: "method_not_allowed", message: "GET only" } }, extra);
          return;
        }
        sendJson(res, 200, { status: "ok" }, extra);
        return;
      }

      // GET /info (doctor)
      if (segments.length === 1 && segments[0] === "info") {
        if (req.method !== "GET") {
          sendJson(res, 405, { error: { code: "method_not_allowed", message: "GET only" } }, extra);
          return;
        }
        sendJson(res, 200, await serverInfo(currentPort()), extra);
        return;
      }

      // GET /events (SSE)
      if (segments.length === 1 && segments[0] === "events") {
        if (req.method !== "GET") {
          sendJson(res, 405, { error: { code: "method_not_allowed", message: "GET only" } }, extra);
          return;
        }
        await serveEvents(req, res, extra);
        return;
      }

      // POST /worktrees/gc (FR4.5). Registered **before** the `/runs` guard below, which is the one
      // place the router answers 404 for an unknown prefix.
      if (segments.length === 2 && segments[0] === "worktrees" && segments[1] === "gc") {
        if (req.method !== "POST") {
          sendJson(res, 405, { error: { code: "method_not_allowed", message: "POST only" } }, extra);
          return;
        }
        const body = GcWorktreesRequestSchema.parse(await readJson(req, maxBodyBytes));
        const result = await options.host.gcWorktrees({
          olderThanMs: parseOlderThan(body.olderThan),
          ...(body.dryRun === undefined ? {} : { dryRun: body.dryRun }),
          ...(body.force === undefined ? {} : { force: body.force }),
          ...(body.deleteBranch === undefined ? {} : { deleteBranch: body.deleteBranch }),
        });
        sendJson(res, 200, GcWorktreesResponseSchema.parse(result), extra);
        return;
      }

      // Database maintenance (`argos db stats|purge|vacuum`). Before the `/runs` guard, like
      // `/worktrees/gc`, so `/db/...` never falls through to the run routes.
      if (segments[0] === "db") {
        const action = segments[1];
        if (segments.length === 2 && action === "stats") {
          if (req.method !== "GET") {
            sendJson(res, 405, { error: { code: "method_not_allowed", message: "GET only" } }, extra);
            return;
          }
          sendJson(res, 200, DbStatsSchema.parse(await options.host.dbStats()), extra);
          return;
        }
        if (segments.length === 2 && action === "purge") {
          if (req.method !== "POST") {
            sendJson(res, 405, { error: { code: "method_not_allowed", message: "POST only" } }, extra);
            return;
          }
          const body = DbPurgeRequestSchema.parse(await readJson(req, maxBodyBytes));
          const result = await options.host.purgeDb({
            olderThanMs: parseOlderThan(body.olderThan),
            ...(body.dryRun === undefined ? {} : { dryRun: body.dryRun }),
            ...(body.vacuum === undefined ? {} : { vacuum: body.vacuum }),
          });
          sendJson(res, 200, DbPurgeResponseSchema.parse(result), extra);
          return;
        }
        if (segments.length === 2 && action === "vacuum") {
          if (req.method !== "POST") {
            sendJson(res, 405, { error: { code: "method_not_allowed", message: "POST only" } }, extra);
            return;
          }
          const result = await options.host.vacuumDb();
          sendJson(res, 200, DbVacuumResponseSchema.parse(result), extra);
          return;
        }
        sendJson(res, 404, { error: { code: "not_found", message: "unknown route" } }, extra);
        return;
      }

      // Schedules (FR10.1). Before the `/runs` guard, like `/worktrees/gc`: an unknown prefix is a
      // 404 answered by that guard, so `/schedules/...` must be claimed here.
      if (segments[0] === "schedules") {
        await handleSchedules(req, res, segments, extra);
        return;
      }

      // Coordination inbox (spec 03 Phase 3 FR6). Before `/runs` like `/schedules`.
      if (segments.length === 1 && segments[0] === "inbox") {
        if (req.method !== "GET") {
          sendJson(res, 405, { error: { code: "method_not_allowed", message: "GET only" } }, extra);
          return;
        }
        const entries = await options.host.listInbox();
        sendJson(
          res,
          200,
          InboxListResponseSchema.parse({ entries: entries.map(toInboxEntryView) }),
          extra,
        );
        return;
      }

      // Coordination items (spec 03 Phase 3 FR6). Read-only except `recheck`, which asks for a fresh
      // read with CAS and writes no evidence/approval; there is deliberately no fact-write route.
      if (segments[0] === "items") {
        if (segments.length === 1) {
          if (req.method !== "GET") {
            sendJson(res, 405, { error: { code: "method_not_allowed", message: "GET only" } }, extra);
            return;
          }
          for (const key of url.searchParams.keys()) {
            if (key !== "state") {
              throw new ArgosError("invalid_request", `unknown query parameter ${JSON.stringify(key)}`);
            }
          }
          const rawState = url.searchParams.get("state");
          const parsedQuery = ItemListQuerySchema.safeParse(
            rawState === null ? {} : { state: rawState },
          );
          if (!parsedQuery.success) {
            throw new ArgosError("invalid_request", "invalid item state filter");
          }
          const items = await options.host.listItems(parsedQuery.data);
          sendJson(res, 200, ItemListResponseSchema.parse({ items }), extra);
          return;
        }
        const itemId = decodeURIComponent(segments[1] ?? "");
        if (itemId === "") {
          sendJson(res, 404, { error: { code: "not_found", message: "missing item id" } }, extra);
          return;
        }
        if (segments.length === 2) {
          if (req.method !== "GET") {
            sendJson(res, 405, { error: { code: "method_not_allowed", message: "GET only" } }, extra);
            return;
          }
          const detail = await options.host.getItemDetail(itemId);
          if (detail === undefined) {
            throw new ArgosError("item_unknown", `unknown coordination item ${JSON.stringify(itemId)}`);
          }
          sendJson(res, 200, ItemDetailSchema.parse(toItemDetail(detail)), extra);
          return;
        }
        if (segments.length === 3 && segments[2] === "history") {
          if (req.method !== "GET") {
            sendJson(res, 405, { error: { code: "method_not_allowed", message: "GET only" } }, extra);
            return;
          }
          const history = await options.host.getItemHistory(itemId);
          if (history === undefined) {
            throw new ArgosError("item_unknown", `unknown coordination item ${JSON.stringify(itemId)}`);
          }
          sendJson(res, 200, ItemHistoryResponseSchema.parse(toItemHistory(history)), extra);
          return;
        }
        if (segments.length === 3 && segments[2] === "recheck") {
          if (req.method !== "POST") {
            sendJson(res, 405, { error: { code: "method_not_allowed", message: "POST only" } }, extra);
            return;
          }
          const body = ItemRecheckRequestSchema.parse(await readJson(req, maxBodyBytes));
          const result = await options.host.recheckItem(itemId, body);
          sendJson(res, 200, ItemRecheckResponseSchema.parse(toItemRecheck(result)), extra);
          return;
        }
        if (segments.length === 5 && segments[2] === "stages" && segments[4] === "explain") {
          if (req.method !== "GET") {
            sendJson(res, 405, { error: { code: "method_not_allowed", message: "GET only" } }, extra);
            return;
          }
          const stageId = decodeURIComponent(segments[3] ?? "");
          if (stageId === "") {
            sendJson(res, 404, { error: { code: "not_found", message: "missing stage id" } }, extra);
            return;
          }
          const evaluation = await options.host.explainItemStage(itemId, stageId);
          sendJson(res, 200, ItemExplainResponseSchema.parse(toItemExplain(evaluation)), extra);
          return;
        }
        sendJson(res, 404, { error: { code: "not_found", message: "unknown route" } }, extra);
        return;
      }

      // Playbook discovery (spec FR4). Claimed before the `/runs` guard, like `/schedules`, so
      // `/playbooks` can never fall through to the run router as an unknown run prefix.
      if (segments.length === 1 && segments[0] === "playbooks") {
        if (req.method !== "GET") {
          sendJson(res, 405, { error: { code: "method_not_allowed", message: "GET only" } }, extra);
          return;
        }
        // The same cwd rules as `POST /runs`: a form that lists playbooks from a bad directory would
        // only fail later, at start time.
        const cwd = url.searchParams.get("cwd") ?? options.cwd ?? process.cwd();
        validateRunCwd(cwd);
        // FR8: the graph and the per-issue detail are opt-in, so every existing client's body stays
        // byte-identical (a `false` here omits both keys, exactly like the pre-editor response).
        const listing = listPlaybooks(cwd, home, {
          graph: url.searchParams.get("graph") === "1",
          issues: url.searchParams.get("issues") === "1",
        });
        sendJson(res, 200, PlaybookListResponseSchema.parse(listing), extra);
        return;
      }

      // The editor's read half (editor spec FR1/FR6) and its one write (FR9–FR13). Claimed beside
      // `/playbooks` and before the `/runs` guard for the same reason: these paths are not run
      // prefixes, so afterwards they would only ever answer `not_found`. `file` comes from the wire
      // and is never trusted — the containment (discovery, realpath, lstat, the text cap) lives in
      // `playbook-write.ts`.
      if (segments.length === 2 && segments[0] === "playbooks" && segments[1] === "file") {
        if (req.method !== "GET" && req.method !== "PUT") {
          sendJson(
            res,
            405,
            { error: { code: "method_not_allowed", message: "GET or PUT" } },
            extra,
          );
          return;
        }
        // `PUT /playbooks/file` (FR9–FR13): the only route in Argos that writes a repository file.
        // Same order as `POST /playbooks/validate` — the strict body first (so an absent
        // `baseSha256` is `invalid_request`), then the cwd rules, then the one write function,
        // which owns containment → digest → verdict → atomic write.
        if (req.method === "PUT") {
          const body = PlaybookSaveRequestSchema.parse(await readJson(req, maxBodyBytes));
          validateRunCwd(body.cwd);
          const saved = writePlaybookFile({
            cwd: body.cwd,
            file: body.file,
            yaml: body.yaml,
            baseSha256: body.baseSha256,
            home,
            ...(body.graph === undefined ? {} : { graph: body.graph }),
          });
          sendJson(res, 200, PlaybookSaveResponseSchema.parse(saved), extra);
          return;
        }
        // FR3: the same cwd rules as `POST /runs`, before any file is read.
        const cwd = url.searchParams.get("cwd") ?? options.cwd ?? process.cwd();
        validateRunCwd(cwd);
        const read = readPlaybookFile({
          cwd,
          file: url.searchParams.get("file") ?? "",
          home,
          // Opt-in, like the listing's `graph=1`: absent means the key is not there at all.
          graph: url.searchParams.get("graph") === "1",
        });
        sendJson(res, 200, PlaybookFileResponseSchema.parse(read), extra);
        return;
      }

      // `POST /playbooks/validate` (editor FR6): the verdict for a buffer, writing nothing. The body
      // reader already caps the payload at 1 MiB; the editor's own 512 KiB cap is enforced below.
      if (segments.length === 2 && segments[0] === "playbooks" && segments[1] === "validate") {
        if (req.method !== "POST") {
          sendJson(res, 405, { error: { code: "method_not_allowed", message: "POST only" } }, extra);
          return;
        }
        const body = PlaybookValidateRequestSchema.parse(await readJson(req, maxBodyBytes));
        validateRunCwd(body.cwd);
        const verdict = validatePlaybookBuffer({
          cwd: body.cwd,
          file: body.file,
          yaml: body.yaml,
          home,
          ...(body.graph === undefined ? {} : { graph: body.graph }),
        });
        sendJson(res, 200, PlaybookVerdictSchema.parse(verdict), extra);
        return;
      }

      if (segments[0] !== "runs") {
        sendJson(res, 404, { error: { code: "not_found", message: "unknown route" } }, extra);
        return;
      }

      // POST /runs
      if (segments.length === 1) {
        if (req.method === "GET") {
          const docs = await options.host.listRuns();
          sendJson(
            res,
            200,
            RunListResponseSchema.parse({
              runs: sortSummaries(docs.map((doc) => toRunSummary(doc))),
            }),
            extra,
          );
          return;
        }
        if (req.method !== "POST") {
          sendJson(res, 405, { error: { code: "method_not_allowed", message: "GET or POST" } }, extra);
          return;
        }
        const body = StartRunRequestSchema.parse(await readJson(req, maxBodyBytes));
        const cwd = body.cwd ?? options.cwd ?? process.cwd();
        // FR3: the request-level executor gate. A value that does not normalize to a known id is
        // `400 invalid_request` here — before the loader runs and before the host is called — while
        // a canonical id the server has no adapter for is the host's `422 executor_unavailable`.
        // The canonical id is what travels, so a record/read model only ever holds `paseo`/`hc`.
        const executor = body.executor === undefined ? undefined : normalizeExecutorId(body.executor);
        // FR6.1: a bad cwd is refused before the loader runs, so no task, worktree, or run exists.
        // FR4.1: the resolve half is shared with a schedule fire, so the two paths cannot drift.
        // The host's home is where `argos serve` was opened, so global playbooks under
        // `<home>/playbooks` resolve even when `--home` differs from `ARGOS_HOME`.
        const resolved = resolveRunRequest({
          playbookId: body.playbookId,
          cwd,
          ...(body.inputs === undefined ? {} : { inputs: body.inputs }),
          ...(home === undefined ? {} : { home }),
        });
        const started = await options.host.startRun({
          ir: resolved.ir,
          inputs: resolved.inputs,
          cwd: resolved.cwd,
          ...(body.isolation === undefined
            ? {}
            : { isolation: body.isolation as IsolationIR }),
          ...(executor === undefined ? {} : { executor }),
          ...(body.clientRequestId === undefined
            ? {}
            : { clientRequestId: body.clientRequestId }),
        });
        sendJson(res, 201, StartRunResponseSchema.parse(started), extra);
        return;
      }

      const runId = decodeURIComponent(segments[1] ?? "");
      if (runId === "") {
        sendJson(res, 404, { error: { code: "not_found", message: "missing run id" } }, extra);
        return;
      }

      // DELETE /runs/:id
      if (segments.length === 2 && req.method === "DELETE") {
        const result = await options.host.removeRun(runId);
        sendJson(res, 200, RemoveRunResponseSchema.parse(result), extra);
        return;
      }

      // GET /runs/:id
      if (segments.length === 2 && req.method === "GET") {
        const doc = await options.host.getRun(runId);
        if (doc === undefined) {
          throw new ArgosError("run_unknown", `unknown run "${runId}"`);
        }
        const [history, gateDocuments] = await Promise.all([
          options.host.getHistory(runId),
          Promise.all(
            doc.record.gates.map(async (gate) => {
              const document = await options.host.getGate(runId, gate.id);
              return [gate.id, document] as const;
            }),
          ),
        ]);
        const documents = new Map<string, GateDocumentWire>();
        for (const [gateId, document] of gateDocuments) {
          if (document !== undefined) documents.set(gateId, gateDocumentWire(document));
        }
        const detail: RunDetail = toRunDetail(doc, history, documents);
        sendJson(res, 200, RunDetailSchema.parse(detail), extra);
        return;
      }

      // POST /runs/:id/cancel
      if (segments.length === 3 && segments[2] === "cancel") {
        if (req.method !== "POST") {
          sendJson(res, 405, { error: { code: "method_not_allowed", message: "POST only" } }, extra);
          return;
        }
        const result = await options.host.cancelRun(runId);
        sendJson(res, 200, CancelRunResponseSchema.parse(result), extra);
        return;
      }

      // POST /runs/:id/retry
      if (segments.length === 3 && segments[2] === "retry") {
        if (req.method !== "POST") {
          sendJson(res, 405, { error: { code: "method_not_allowed", message: "POST only" } }, extra);
          return;
        }
        const body = RetryRequestSchema.parse(await readJson(req, maxBodyBytes));
        const started = await options.host.retryStep(runId, body.stepId);
        sendJson(res, 201, StartRunResponseSchema.parse(started), extra);
        return;
      }

      // POST /runs/:id/fork (S-FR1): a new run from one step, with the definition reloaded.
      if (segments.length === 3 && segments[2] === "fork") {
        if (req.method !== "POST") {
          sendJson(res, 405, { error: { code: "method_not_allowed", message: "POST only" } }, extra);
          return;
        }
        const body = ForkRequestSchema.parse(await readJson(req, maxBodyBytes));
        // Same discovery root a start uses, so the reload finds the same playbook family.
        const started = await options.host.forkRun(runId, body.stepId, { home });
        sendJson(res, 201, StartRunResponseSchema.parse(started), extra);
        return;
      }

      // POST /runs/:id/worktree/remove (FR4.1). Path and branch come from the record only.
      if (segments.length === 4 && segments[2] === "worktree" && segments[3] === "remove") {
        if (req.method !== "POST") {
          sendJson(res, 405, { error: { code: "method_not_allowed", message: "POST only" } }, extra);
          return;
        }
        const body = RemoveWorktreeRequestSchema.parse(await readJson(req, maxBodyBytes));
        const result = await options.host.removeWorktree(runId, {
          ...(body.force === undefined ? {} : { force: body.force }),
          ...(body.deleteBranch === undefined ? {} : { deleteBranch: body.deleteBranch }),
        });
        sendJson(res, 200, RemoveWorktreeResponseSchema.parse(result), extra);
        return;
      }

      // POST /runs/:id/gates/:gateId
      if (segments.length === 4 && segments[2] === "gates") {
        if (req.method !== "POST") {
          sendJson(res, 405, { error: { code: "method_not_allowed", message: "POST only" } }, extra);
          return;
        }
        const gateId = decodeURIComponent(segments[3] ?? "");
        const body = DecideGateRequestSchema.parse(await readJson(req, maxBodyBytes));
        const receipt = await options.host.decideGate(runId, gateId, body.decision, {
          ...(body.comment === undefined ? {} : { comment: body.comment }),
          ...(body.decidedBy === undefined ? {} : { decidedBy: body.decidedBy }),
          ...(body.decidedVia === undefined ? {} : { decidedVia: body.decidedVia }),
          ...(body.clientRequestId === undefined
            ? {}
            : { clientRequestId: body.clientRequestId }),
        });
        sendJson(res, 200, GateDecisionResponseSchema.parse(receipt), extra);
        return;
      }

      sendJson(res, 404, { error: { code: "not_found", message: "unknown route" } }, extra);
    } catch (error) {
      sendError(res, error, log);
    }
  };

  const server = createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => {
      sendError(res, error, log);
    });
  });
  const detach = options.host.observeRuns((runId) => {
    for (const client of sseClients) client.push(runId);
  });

  const port = options.port ?? defaultPort();
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
  server.on("error", (error) => {
    log(`[argos] rpc server error: ${errorMessage(error)}`);
  });

  const actualPort = currentPort();
  const url = `http://127.0.0.1:${actualPort}`;
  let closing: Promise<void> | undefined;

  const close = (): Promise<void> => {
    if (closing !== undefined) return closing;
    closing = (async () => {
      detach();
      for (const client of [...sseClients]) client.close();
      sseClients.clear();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      });
    })();
    return closing;
  };

  return { server, port: actualPort, token, url, host: options.host, close };
}
