/**
 * `argos serve` (FR2/FR25) — the **only** process that opens `$ARGOS_HOME/argos.sqlite`.
 *
 * It builds the executor registry (`paseo` always, `hc` when a real herdr-core answers inside the
 * 5 s probe or when the test-only `ARGOS_FAKE_EXECUTOR=hc` selects the deterministic fake, `rex`
 * when a real Rex server answers inside the same probe or when `ARGOS_FAKE_EXECUTOR=rex` selects its
 * fake), opens `ArgosHost` (pid file + SQLite +
 * `resume()`), ensures the bearer token, starts the loopback RPC server, prints one stderr line
 * naming the registry, and waits for SIGINT/SIGTERM to close both gracefully. The host is retried
 * once on a transient open failure; `storage_locked` and `executor_unavailable` are never retried
 * because another live process owns the home and a missing adapter does not appear by waiting.
 *
 * `hc` is the preferred substrate: with no `--default-executor`/`ARGOS_EXECUTOR`, a server whose
 * core answered starts every run on `hc`, and one whose probe failed starts them on `paseo` (the
 * registry's `paseo` entry, which always exists). `rex` is a peer substrate, never a default: an id
 * the operator names is never substituted.
 */

import { resolve } from "node:path";

import { argosHome, isArgosError } from "@thaodangspace/argos-core";
import {
  DEFAULT_EXECUTOR_ID,
  EXECUTOR_IDS,
  EXECUTOR_TEMPLATE_LIMIT,
  PREFERRED_EXECUTOR_ID,
  CoordinationModeSchema,
  executorIdFor,
  type CoordinationMode,
  type ExecutorId,
  type ExecutorInfo,
} from "@thaodangspace/argos-core/rpc";
import {
  ArgosHost,
  createRpcServer,
  type ArgosHostOptions,
} from "@thaodangspace/argos-core/rpc/server";
import {
  ModelCatalog,
  createAgentStepExecutor,
  createFakeStepExecutor,
  createPaseoPort,
  fakeProviderCatalog,
  type PaseoClientPort,
} from "@thaodangspace/argos-core/paseo";
import {
  FAKE_HC_VERSION,
  HC_PROTOCOL_GENERATION,
  HcCatalog,
  createFakeHcPort,
  createHcClient,
  createHcStepExecutor,
  type HcClient,
  type HcHerdrLabels,
} from "@thaodangspace/argos-core/hc";
import {
  FAKE_REX_VERSION,
  RexCatalog,
  RexTransportError,
  RexUnavailableError,
  createFakeRexPort,
  createRexClient,
  createRexStepExecutor,
  type RexClient,
  type RexHello,
  type RexServerVersion,
} from "@thaodangspace/argos-core/rex";
import type { PaseoProbe } from "@thaodangspace/argos-core/rpc/server";

import { flag, rejectUnknownFlags, type ParsedArgs } from "../args.js";
import { inspectUi, resolveUiDir } from "../ui-dir.js";
import {
  EXIT_RUNTIME,
  REQUIRED_NODE_VERSION,
  nodeVersionOk,
  type CliIo,
} from "../output.js";

/**
 * FR10.4: one fire outcome, as `ArgosHost.observeScheduleFires` announces it. Derived from the host
 * method so the CLI never imports `@thaodangspace/argos-core/durable` (the import-graph guard forbids it).
 */
type ScheduleFireListener = Parameters<ArgosHost["observeScheduleFires"]>[0];
export type ScheduleFireEvent = Parameters<ScheduleFireListener>[0];

/**
 * The single stderr line `argos serve` prints per fire (FR10.4), including its newline.
 *
 * It carries the schedule id, the ISO fire time, the status, and then either the run the fire
 * started or the error code that refused it. It never contains an input value — and the event it
 * reads has no inputs at all.
 */
export function formatScheduleFireLine(event: ScheduleFireEvent): string {
  const head = `[argos] schedule ${event.scheduleId} ${new Date(event.fireAt).toISOString()} ${event.status}`;
  const tail =
    event.runId !== undefined
      ? ` run ${event.runId}`
      : event.errorCode !== undefined && event.errorCode !== null
        ? ` ${event.errorCode}`
        : event.count !== undefined
          ? ` ${event.count}`
          : "";
  return `${head}${tail}\n`;
}

/**
 * FR9/NFR: the one stderr line `argos serve` prints at startup listing the registry, e.g.
 * `[argos] executors: hc (default), rex, paseo`. Ids only — never a path, a token, or an input
 * value.
 */
export function formatExecutorLine(executors: readonly ExecutorInfo[]): string {
  const listed = executors.map((executor) => (executor.default ? `${executor.id} (default)` : executor.id));
  return `[argos] executors: ${listed.length === 0 ? "(none)" : listed.join(", ")}\n`;
}

/**
 * FR16: the substrate a run starts on when the request, the schedule, and the playbook all say
 * nothing — `--default-executor`/`ARGOS_EXECUTOR` when the operator named one (verbatim: a name the
 * registry cannot run is refused, never substituted), else `hc` (the preferred substrate) as soon as
 * its adapter registered, else `paseo`, the one entry the registry always carries.
 */
export function resolveDefaultExecutor(
  requested: ExecutorId | undefined,
  hcRegistered: boolean,
): ExecutorId {
  if (requested !== undefined) return requested;
  return hcRegistered ? PREFERRED_EXECUTOR_ID : DEFAULT_EXECUTOR_ID;
}

/**
 * FR9: whether this process may probe a real herdr-core at all.
 *
 * A test-only server is hermetic: with `ARGOS_FAKE_PASEO=1` (the Paseo fake) or any
 * `ARGOS_FAKE_EXECUTOR` selection (`hc`, `rex`, …), the **real** `hc` client is neither probed nor
 * registered, so `npm test` and the E2E suite never depend on whatever core happens to run on the
 * machine — the same rule {@link shouldProbeRex} applies to `rex`. An empty `ARGOS_FAKE_EXECUTOR` is
 * no selection, so a real core is probed.
 */
export function shouldProbeHc(env: Readonly<Record<string, string | undefined>>): boolean {
  if (env["ARGOS_FAKE_PASEO"] === "1") return false;
  const fake = env["ARGOS_FAKE_EXECUTOR"];
  return fake === undefined || fake.trim().length === 0;
}

function configuredPort(value: string | undefined): number {
  const raw = value ?? process.env["ARGOS_PORT"];
  if (raw === undefined) return 7676;
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 7676;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Bound startup catalog discovery so a down daemon cannot block `argos serve`. */
function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`no answer within ${ms} ms`));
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

/** Open once, then once more after a short pause unless the home is owned by a live process. */
async function openHost(options: ArgosHostOptions): Promise<ArgosHost> {
  try {
    return await ArgosHost.open(options);
  } catch (error) {
    // Neither an owned home nor an unusable default executor gets better by trying again: both are
    // decided before anything is opened/created, and a retry would only delay the same refusal.
    if (isArgosError(error) && (error.code === "storage_locked" || error.code === "executor_unavailable")) {
      throw error;
    }
    await delay(250);
    return ArgosHost.open(options);
  }
}

interface Dependencies {
  readonly host: ArgosHost;
  readonly probe: PaseoProbe;
  readonly close: () => Promise<void>;
}

/**
 * FR9: the same 5 s bound for every startup probe (the provider catalog, herdr-core, and Rex), so
 * a down daemon, core, or server never blocks `argos serve`.
 */
const PROBE_TIMEOUT_MS = 5_000;

/** FR9: what `argos serve` needs from one `hc` registration. */
interface HcRegistration {
  readonly executor: ArgosHostOptions["executor"];
  readonly catalog: HcCatalog;
  /** FR9: the reachability/version the registry publishes (`GET /info`, `argos doctor`). */
  readonly info: {
    readonly reachable: boolean;
    readonly version?: string;
    readonly error?: string;
    /** FR16: the live `hc/<template>` roster, sorted and capped where it is built. */
    readonly templates?: readonly string[];
  };
  readonly close: () => Promise<void>;
}

/**
 * FR16: the roster `/info` publishes for `hc`, from the catalog the executor was built with.
 *
 * `HcCatalog.targets` is already sorted; sorting again is free and keeps the producer's contract
 * ("sorted, capped, truncated silently" — D6) true no matter what a future catalog returns. No new
 * probe and no new socket call: this is the same list `templates.list` answered at startup.
 */
function hcTemplateRoster(catalog: HcCatalog): readonly string[] {
  return [...catalog.targets].sort().slice(0, EXECUTOR_TEMPLATE_LIMIT);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * FR19: the Herdr app's `herdr.space`/`herdr.tab` labels, from the environment.
 *
 * The app adopts any terminal carrying them into a space, so a step is a pane there while it runs
 * (its pane closes with its terminal). Nothing else reads a label, and without the app they are
 * inert: this is on by default, off with `ARGOS_HERDR=0`. `ARGOS_HERDR_SPACE` names the space
 * (default `argos`), `ARGOS_HERDR_TAB` pins one tab (default: the run id, one tab per run).
 */
export function herdrLabels(): HcHerdrLabels | undefined {
  if (process.env["ARGOS_HERDR"] === "0") return undefined;
  const space = process.env["ARGOS_HERDR_SPACE"]?.trim() ?? "";
  const tab = process.env["ARGOS_HERDR_TAB"]?.trim() ?? "";
  return {
    space: space.length > 0 ? space : "argos",
    ...(tab.length > 0 ? { tab } : {}),
  };
}

/**
 * FR9/FR16: the `hc` half of the executor registry.
 *
 * - `ARGOS_FAKE_EXECUTOR=hc` (test only) registers the deterministic fake port, file-backed under
 *   `ARGOS_FAKE_HC_DIR` (else `$ARGOS_HOME`) so a restarted `argos serve` adopts the terminals its
 *   predecessor created. No socket is opened and no real core is probed.
 * - Otherwise, on a server that is not test-only ({@link shouldProbeHc}), a real core is probed
 *   inside {@link PROBE_TIMEOUT_MS}: `hello` (protocol generation 1) then `server.status`, then
 *   `templates.list` for the `hc/<template>` catalog. A down/incompatible/missing core is a
 *   **warning**, never a startup failure: the registry simply does not advertise `hc`, and every
 *   other substrate keeps working.
 *
 * Any other fake selection (`ARGOS_FAKE_PASEO=1`, `ARGOS_FAKE_EXECUTOR=rex`, …) leaves `hc`
 * deliberately absent: a test-only server must not depend on whatever core happens to run on the
 * machine.
 *
 * Exported, with the client injectable, so the probe rule can be pinned without a socket (the
 * `buildRexRegistration` precedent).
 */
export async function buildHcRegistration(
  home: string,
  io: CliIo,
  createClient: () => HcClient = createHcClient,
): Promise<HcRegistration | undefined> {
  const herdr = herdrLabels();
  if (process.env["ARGOS_FAKE_EXECUTOR"] === "hc") {
    io.stderr(
      "[argos] ARGOS_FAKE_EXECUTOR=hc: using the deterministic herdr-core test executor\n",
    );
    const fakeDir = process.env["ARGOS_FAKE_HC_DIR"];
    const port = createFakeHcPort({ statePath: resolve(fakeDir ?? home) });
    const catalog = HcCatalog.fromTemplates(await port.templatesList());
    return {
      executor: createHcStepExecutor({
        port,
        catalog,
        home,
        ...(herdr === undefined ? {} : { herdr }),
      }),
      catalog,
      info: { reachable: true, version: FAKE_HC_VERSION, templates: hcTemplateRoster(catalog) },
      close: async () => undefined,
    };
  }
  if (!shouldProbeHc(process.env)) return undefined;

  const client = createClient();
  try {
    const hello = await within(client.hello(), PROBE_TIMEOUT_MS);
    if (hello.generation !== HC_PROTOCOL_GENERATION) {
      throw new Error(
        `the core speaks protocol generation ${hello.generation}; Argos needs ${HC_PROTOCOL_GENERATION}`,
      );
    }
    const status = await within(client.serverStatus(), PROBE_TIMEOUT_MS);
    const catalog = await within(HcCatalog.load(client), PROBE_TIMEOUT_MS);
    return {
      executor: createHcStepExecutor({
        port: client,
        catalog,
        home,
        ...(herdr === undefined ? {} : { herdr }),
      }),
      catalog,
      info: {
        reachable: true,
        ...(status.version.length === 0 ? {} : { version: status.version }),
        templates: hcTemplateRoster(catalog),
      },
      close: () => client.close(),
    };
  } catch (error) {
    io.stderr(
      `[argos] warning: herdr-core is not available (${errorText(error)}); the hc executor is not registered\n`,
    );
    await client.close().catch(() => undefined);
    return undefined;
  }
}

/** FR8: what `argos serve` needs from one `rex` registration. */
export interface RexRegistration {
  readonly executor: ArgosHostOptions["executor"];
  readonly catalog: RexCatalog;
  /**
   * FR8/FR12/FR20: the reachability, the version, the revisions, and the agent roster `/info`
   * publishes.
   */
  readonly info: {
    readonly reachable: boolean;
    readonly version?: string;
    /** FR20: the protocol revisions the welcome negotiated, `api` (used) and `server` (newest). */
    readonly revisions: { readonly api: number; readonly server: number };
    /** FR12: the live `rex/<name>` roster, sorted and capped where it is built. */
    readonly templates?: readonly string[];
  };
  readonly close: () => Promise<void>;
}

/** FR8/FR20: what a successful `rex` probe learned — the build, and the welcome it negotiated. */
export interface RexProbe {
  readonly version: string;
  readonly hello: RexHello;
}

/** FR8: the two calls a probe makes, plus the close a failed probe must not leak. */
export interface RexProbeClient {
  hello(): Promise<RexHello>;
  serverVersion(): Promise<RexServerVersion>;
  close(): Promise<void>;
}

/**
 * FR8: whether this process may probe a real Rex server at all.
 *
 * A test-only server is hermetic: with `ARGOS_FAKE_PASEO=1` (the Paseo fake) or any
 * `ARGOS_FAKE_EXECUTOR` selection, the **real** `rex` client is neither probed nor registered, so
 * `npm test` and the E2E suite never depend on whatever Rex happens to run on the machine — the
 * same rule {@link shouldProbeHc} applies to `hc`. `ARGOS_FAKE_EXECUTOR=rex` is not a probe at all:
 * {@link buildRexRegistration} registers the deterministic fake before this check, so a test-only
 * server can run a rex playbook while `ARGOS_FAKE_PASEO=1` is set too.
 */
export function shouldProbeRex(env: Readonly<Record<string, string | undefined>>): boolean {
  if (env["ARGOS_FAKE_PASEO"] === "1") return false;
  const fake = env["ARGOS_FAKE_EXECUTOR"];
  return fake === undefined || fake.trim().length === 0;
}

/** The `errno` of a socket failure (`ECONNREFUSED`, `ENOENT`), never a path. */
function errnoOf(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const code = (value as { code?: unknown }).code;
  return typeof code === "string" && /^E[A-Z]+$/.test(code) ? code : undefined;
}

/**
 * FR8: the value-free reason a `rex` probe failed.
 *
 * The control client puts its resolved endpoint into a `RexTransportError` message (`cannot reach
 * the rex server at unix /Users/…/server.sock`), so a transport failure is reported by its errno
 * alone; a `RexUnavailableError` message names only protocols and revisions, which is exactly the
 * advice an operator needs. No path, token, or payload can reach the warning.
 */
export function rexProbeReason(error: unknown): string {
  if (error instanceof RexUnavailableError) return error.message;
  if (error instanceof RexTransportError) {
    return errnoOf(error.cause) ?? "cannot reach the rex endpoint";
  }
  return (
    errnoOf(error) ??
    (error instanceof Error && error.name.length > 0 ? error.name : "unreachable")
  );
}

/**
 * FR8: probe one Rex server exactly once — `hello` (the welcome, which also gates the protocol and
 * the `api_revision` range) then `server.version` — each bounded by {@link PROBE_TIMEOUT_MS}.
 *
 * Returns the server's `rex_version` and the welcome it negotiated (FR20 publishes both revisions)
 * on success, and leaves the client open for the step executor. Any failure (transport, an
 * unsupported revision, a malformed welcome) is exactly one stderr warning naming the id and the
 * reason, and the client is closed so a refused registration leaks nothing. Never retried: the next
 * `argos serve` start is the retry.
 */
export async function probeRex(io: CliIo, client: RexProbeClient): Promise<RexProbe | undefined> {
  try {
    const hello = await within(client.hello(), PROBE_TIMEOUT_MS);
    const version = await within(client.serverVersion(), PROBE_TIMEOUT_MS);
    return { version: version.rex_version, hello };
  } catch (error) {
    io.stderr(rexWarning(error));
    await client.close().catch(() => undefined);
    return undefined;
  }
}

/** FR8: the one warning a refused `rex` registration prints — an id and a reason, nothing else. */
function rexWarning(error: unknown): string {
  return `[argos] warning: the rex server is not available (${rexProbeReason(error)}); the rex executor is not registered\n`;
}

/**
 * FR12/FR16/FR20: the descriptor `/info` publishes for a probed `rex`, from the catalog the
 * executor was built with. `RexCatalog.describe()` is already sorted; sorting again is free and
 * keeps "sorted, capped, truncated silently" true whatever the catalog returns. `revisions` is the
 * welcome's two numbers, never a second call — `api_revision` is the revision every later message
 * uses and `api_server_revision` is the server's own newest. The capabilities are the host's
 * `DEFAULT_EXECUTOR_CAPABILITIES.rex` (`structuredOutput: false`: Rex has no `outputSchema`
 * channel), never an invented override.
 */
export function rexInfo(probe: RexProbe, catalog: RexCatalog): RexRegistration["info"] {
  return {
    reachable: true,
    ...(probe.version.length === 0 ? {} : { version: probe.version }),
    revisions: { api: probe.hello.api_revision, server: probe.hello.api_server_revision },
    templates: [...catalog.describe()].sort().slice(0, EXECUTOR_TEMPLATE_LIMIT),
  };
}

/**
 * FR8/FR9: the `rex` half of the executor registry.
 *
 * - `ARGOS_FAKE_EXECUTOR=rex` (test only) registers the deterministic fake port, file-backed under
 *   `ARGOS_FAKE_REX_DIR` (else `$ARGOS_HOME`) so a restarted `argos serve` adopts the blocks its
 *   predecessor created. No socket is opened, no program is spawned, and the check runs **before**
 *   {@link shouldProbeRex}, so the fake still registers on a server that is otherwise test-only
 *   (`ARGOS_FAKE_PASEO=1`, which the E2E needs). `hc` stays absent in that mode: the fake selection
 *   is one substrate, never a registry of fakes.
 * - Otherwise a real server is probed once ({@link probeRex}), its `$ARGOS_HOME/rex/agents` catalog
 *   read once, and a `StepExecutor` built over the same live control connection. A failed probe —
 *   or an endpoint that cannot even be resolved (a malformed `ARGOS_REX_SERVER`, a platform with no
 *   default) — is a **warning**, never a startup failure: the registry does not advertise `rex`, and
 *   a run or schedule pinned to it is `executor_unavailable` naming the registered set.
 *
 * Exported so the failure path can be pinned without a socket (the `hcTemplatesCheck` precedent).
 */
export async function buildRexRegistration(
  home: string,
  io: CliIo,
): Promise<RexRegistration | undefined> {
  if (process.env["ARGOS_FAKE_EXECUTOR"] === "rex") {
    io.stderr(
      "[argos] ARGOS_FAKE_EXECUTOR=rex: using the deterministic rex test executor\n",
    );
    const fakeDir = process.env["ARGOS_FAKE_REX_DIR"];
    const port = createFakeRexPort({ statePath: resolve(fakeDir ?? home) });
    const catalog = RexCatalog.load(home);
    return {
      // `home` is what a `file`-mode agent's prompt file lives under (`<home>/rex/prompts`, FR11).
      executor: createRexStepExecutor({ port, catalog, home }),
      catalog,
      info: rexInfo({ version: FAKE_REX_VERSION, hello: await port.hello() }, catalog),
      close: async () => undefined,
    };
  }
  if (!shouldProbeRex(process.env)) return undefined;
  let client: RexClient;
  try {
    client = createRexClient();
  } catch (error) {
    io.stderr(rexWarning(error));
    return undefined;
  }
  const probe = await probeRex(io, client);
  if (probe === undefined) return undefined;
  const catalog = RexCatalog.load(home);
  return {
    // `home` is what a `file`-mode agent's prompt file lives under (`<home>/rex/prompts`, FR11).
    executor: createRexStepExecutor({ port: client, catalog, home }),
    catalog,
    info: rexInfo(probe, catalog),
    close: () => client.close(),
  };
}

async function buildDependencies(
  home: string,
  io: CliIo,
  requested: ExecutorId | undefined,
  coordination: CoordinationMode,
): Promise<Dependencies> {
  const hc = await buildHcRegistration(home, io);
  const rex = await buildRexRegistration(home, io);
  // FR16: the operator's choice wins; with none, `hc` (the preferred substrate) when its adapter is
  // registered, else `paseo` — the entry `ArgosHost.open` always receives.
  const defaultExecutor = resolveDefaultExecutor(requested, hc !== undefined);
  // The registry additions of a registered `hc`: its executor, its template catalog, and the
  // reachability `/info` reports. `paseo` stays `options.executor` and its own catalog option, so
  // the descriptors and executor maps must be **merged**, never spread over each other — that is
  // why `rex` lands in the same three maps rather than in a fourth option.
  const executors: NonNullable<ArgosHostOptions["executors"]> = {
    ...(hc === undefined ? {} : { hc: hc.executor }),
    ...(rex === undefined ? {} : { rex: rex.executor }),
  };
  const catalogs: NonNullable<ArgosHostOptions["catalogs"]> = {
    ...(hc === undefined ? {} : { hc: hc.catalog }),
    ...(rex === undefined ? {} : { rex: rex.catalog }),
  };
  const registryInfo: NonNullable<ArgosHostOptions["executorInfo"]> = {
    ...(hc === undefined ? {} : { hc: hc.info }),
    ...(rex === undefined ? {} : { rex: rex.info }),
  };
  const closeHc = hc === undefined ? async (): Promise<void> => undefined : hc.close;
  const closeRex = rex === undefined ? async (): Promise<void> => undefined : rex.close;
  /** Close every adapter this process opened besides `paseo`, in registry order. */
  const closeRegistry = async (): Promise<void> => {
    try {
      await closeHc();
    } finally {
      await closeRex();
    }
  };

  try {
    if (process.env["ARGOS_FAKE_PASEO"] === "1") {
      io.stderr("[argos] ARGOS_FAKE_PASEO=1: using the deterministic test-only executor\n");
      const catalog = ModelCatalog.fromSnapshot(fakeProviderCatalog());
      // File-backed by default so a restarted `argos serve` adopts the fake agents it created in
      // its previous lifetime (Phase 10 D17). `ARGOS_FAKE_PASEO_DIR` moves the state elsewhere.
      const fakeDir = process.env["ARGOS_FAKE_PASEO_DIR"];
      const host = await openHost({
        home,
        executor: createFakeStepExecutor({
          statePath: fakeDir === undefined ? home : resolve(fakeDir),
        }),
        modelCatalog: catalog,
        defaultExecutor,
        executorInfo: { paseo: { reachable: true }, ...registryInfo },
        executors,
        catalogs,
        // FR10.4: registered before the first tick, so a catch-up fire during `open()` still prints.
        onScheduleFire: (event) => io.stderr(formatScheduleFireLine(event)),
        coordination: { mode: coordination },
      });
      return {
        host,
        probe: { mode: "fake", snapshot: async () => fakeProviderCatalog() },
        close: closeRegistry,
      };
    }

    const paseo: PaseoClientPort = createPaseoPort();
    let catalog: ModelCatalog | undefined;
    let catalogError: string | undefined;
    try {
      catalog = await within(ModelCatalog.load(paseo), PROBE_TIMEOUT_MS);
    } catch (error) {
      catalogError = errorText(error);
      io.stderr(
        `[argos] warning: could not load the provider catalog (${catalogError}); runs will fail until the daemon is reachable\n`,
      );
    }
    const executor = createAgentStepExecutor({
      port: paseo,
      ...(catalog === undefined ? {} : { catalog }),
    });
    const host = await openHost({
      home,
      executor,
      ...(catalog === undefined ? {} : { modelCatalog: catalog }),
      defaultExecutor,
      // FR9: paseo's own reachability, so `argos doctor` can show every registered substrate.
      executorInfo: {
        paseo:
          catalog === undefined
            ? {
                reachable: false,
                error: "the Paseo provider catalog could not be loaded",
              }
            : { reachable: true },
        ...registryInfo,
      },
      executors,
      catalogs,
      onScheduleFire: (event) => io.stderr(formatScheduleFireLine(event)),
      coordination: { mode: coordination },
    });
    return {
      host,
      probe: {
        url: paseo.url,
        mode: "live",
        snapshot: () => paseo.providersSnapshot(),
      },
      close: async () => {
        try {
          await paseo.close();
        } finally {
          await closeRegistry();
        }
      },
    };
  } catch (error) {
    // A failed open must not leak the sockets this process already opened.
    await closeRegistry().catch(() => undefined);
    throw error;
  }
}

export async function serveCommand(args: ParsedArgs, io: CliIo): Promise<number> {
  const unknown = rejectUnknownFlags(args, ["port", "home", "default-executor", "coordination"]);
  if (unknown !== undefined) {
    io.stderr(`argos: ${unknown}\n`);
    return EXIT_RUNTIME;
  }
  if (!nodeVersionOk()) {
    io.stderr(
      `argos: Node ${process.versions.node} is too old; Argos needs ${REQUIRED_NODE_VERSION} (built-in SQLite)\n`,
    );
    return EXIT_RUNTIME;
  }
  const homeFlag = flag(args, "home");
  const home = resolve(homeFlag ?? argosHome());
  const portFlag = flag(args, "port");
  if (portFlag !== undefined && !/^\d+$/.test(portFlag)) {
    io.stderr("argos: --port must be a non-negative integer\n");
    return EXIT_RUNTIME;
  }
  const port = configuredPort(portFlag);

  // FR16: `--default-executor`, else `ARGOS_EXECUTOR`, else the preferred substrate (`hc` when its
  // adapter registered, else `paseo` — resolved once the registry is known). A value that is not an
  // executor at all is refused here, before anything is opened; a known id the registry does not
  // carry is refused by `ArgosHost.open` with `executor_unavailable`, naming the id and the
  // registered set. Either way no home, pid file, or database is touched.
  const executorValue = flag(args, "default-executor") ?? process.env["ARGOS_EXECUTOR"];
  const resolvedExecutor = executorValue === undefined ? undefined : executorIdFor(executorValue);
  if (executorValue !== undefined && resolvedExecutor === undefined) {
    io.stderr(
      `argos: --default-executor ${JSON.stringify(executorValue)} is unknown: use one of ${EXECUTOR_IDS.join(", ")}\n`,
    );
    return EXIT_RUNTIME;
  }

  const coordinationValue =
    flag(args, "coordination") ?? process.env["ARGOS_COORDINATION"] ?? "off";
  const parsedCoordination = CoordinationModeSchema.safeParse(coordinationValue);
  if (!parsedCoordination.success) {
    io.stderr(
      `argos: --coordination ${JSON.stringify(coordinationValue)} is unknown: use off or shadow\n`,
    );
    return EXIT_RUNTIME;
  }
  const coordination = parsedCoordination.data;

  let dependencies: Dependencies | undefined;
  try {
    dependencies = await buildDependencies(home, io, resolvedExecutor, coordination);
    // FR9/NFR Observability: one stderr line naming the registry and the default. `--json` keeps
    // stdout to its single receipt line, so this never disturbs the startup contract.
    io.stderr(formatExecutorLine(dependencies.host.executors));
    // Spec FR18: `ARGOS_UI_DIR` → the UI copied into the package. A configured directory that is
    // missing its shell is a warning (API-only), never a startup failure.
    const uiDir = resolveUiDir(process.env);
    const ui = inspectUi(uiDir);
    if (uiDir !== undefined && ui === undefined) {
      io.stderr(
        `[argos] warning: no UI at ${uiDir} (missing index.html); serving the API only\n`,
      );
    }
    const server = await createRpcServer({
      host: dependencies.host,
      home,
      port,
      cwd: process.cwd(),
      paseo: dependencies.probe,
      ...(ui === undefined ? {} : { ui: { dir: ui.dir } }),
    });
    if (ui !== undefined) {
      io.stderr(`[argos] ui ${ui.dir}${ui.buildId === undefined ? "" : ` (build ${ui.buildId})`}\n`);
    }

    if (args.json) {
      io.stdout(
        `${JSON.stringify({ port: server.port, home, pid: process.pid })}\n`,
      );
    } else {
      io.stdout(`[argos] listening on ${server.url} (home ${home}, pid ${process.pid})\n`);
    }

    // FR10.4: the fire line is already wired through `ArgosHost.open` (`onScheduleFire`), so a
    // catch-up fire that runs while the host opens is announced too. A JSON `serve` still keeps
    // stdout to one line.

    return await new Promise<number>((resolve) => {
      let stopping = false;
      const shutdown = (): void => {
        if (stopping) return;
        stopping = true;
        void (async () => {
          try {
            await server.close();
          } finally {
            try {
              await dependencies?.host.close();
            } finally {
              await dependencies?.close().catch(() => undefined);
              resolve(0);
            }
          }
        })();
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });
  } catch (error) {
    const code = isArgosError(error) ? error.code : "internal_error";
    const message = error instanceof Error ? error.message : String(error);
    await dependencies?.host.close().catch(() => undefined);
    await dependencies?.close().catch(() => undefined);
    if (args.json) {
      io.stderr(`${JSON.stringify({ error: { code, message } })}\n`);
    } else {
      io.stderr(`argos: ${code}: ${message}\n`);
    }
    return EXIT_RUNTIME;
  }
}
