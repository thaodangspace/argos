# AGENTS.md

Argos is a durable YAML playbook engine for Paseo agents. A repository declares its workflow in
`.argos/playbooks/*.yaml`; a deterministic engine executes it, launching Paseo agents — or
herdr-core (`hc`) terminals — for the work inside each step, with parallel steps, human gates, loops,
script steps, worktree isolation, crash-safe resumption, and cron schedules that fire playbooks
unattended. v1 (Phases 1–10) is complete; `npm test`, `npm run typecheck`, and `npm run test:e2e` are
green.

Approved spec and plan:
`/Users/dt/code/brain/spec/2026/Nov/11/03_spec_argos_yaml_playbook_engine.md` and
`03_impl_argos_yaml_playbook_engine.md`. The earlier 02 spec is superseded (no LLM in the control
path; YAML playbooks/DAG/gates/loops replace the orchestrator loop). The executor registry and the
herdr-core adapter come from
`/Users/dt/code/brain/spec/2026/Nov/16/01_spec_argos_multi_provider_runs.md` and
`01_impl_argos_multi_provider_runs.md`.

## Layout

| Workspace | Package | Role |
|---|---|---|
| `packages/core` | `@thaodangspace/argos-core` | loader, engine, durable host, git helpers, RPC server, Paseo + herdr-core adapters |
| `packages/cli` | `@thaodangspace/argos` | `argos` CLI; HTTP client of `argos serve`, never opens SQLite (`templates/packs/` carries the bundled hc template packs: plain `.mjs`, outside `tsc -b`) |
| `packages/web` | `@thaodangspace/argos-web` | SvelteKit SPA served by `argos serve` under `/ui`; HTTP client, never opens SQLite |

No source files live outside `packages/*`. TypeScript ESM, `module`/`moduleResolution`
`NodeNext` (relative imports need `.js` extensions), Node `>=22.13` (`node:sqlite` is unflagged
from 22.13).
`packages/core/src/git/` is the only directory (with `durable/tasks/script.ts`) allowed to import
`node:child_process` in `src/`, and it is exported on the `@thaodangspace/argos-core/git` subpath,
never the root. The bundled pack programs (`packages/cli/templates/packs/*/*.mjs`) are standalone
assets, not `src/`: they spawn their own agent inside hc's terminal, and no CLI source file spawns
anything.
`packages/core/src/schedule/` holds the two scheduler primitives: `next.ts` is the **only**
`croner` user (built paused, with no callback, so it is a calculator and never arms a timer) and
`model.ts` is the zod-only schedule model (ids, bounds, fire entries, `catchUp`/`keep`
normalization) that `rpc/contracts.ts` imports, so the CLI and the web UI bundle neither `croner`
nor a timer.

`packages/core/src/executor/` is the Node-free executor model (`model.ts`: `EXECUTOR_IDS` in
registry order — `hc` first, then `rex`, then `paseo` — `PREFERRED_EXECUTOR_ID` (`hc`, the substrate a server
starts runs on), `DEFAULT_EXECUTOR_ID` (`paseo`, the legacy id a run record may omit),
one normalizer accepting `herdr`/`herdr-core`, `DEFAULT_EXECUTOR_CAPABILITIES`, and
the `ExecutorInfo` schema) plus the shared structured-result parser (`output.ts`: schema
compilation and `parseStepResult`), which both adapters use.

**Rex has no template roster, so Argos keeps the argv.** `packages/core/src/rex/catalog.ts` reads
`$ARGOS_HOME/rex/agents/<name>.json` (`{argv, cwd?, input, promptArg?}`, strict) into the
`rex/<name>` targets the host's existing `missingTargets` check refuses as `model_unavailable`; the
directory is an operator-owned registry, written offline by `argos rex agents add|ls|rm`
(`packages/cli/src/commands/rex-agents.ts`, which restates the schema because the CLI may not import
the adapter — `packages/cli/test/rex-agents.test.ts` is the parity test) and read once at
`argos serve` start.

`packages/core/src/view/` is the shared, DOM-free UI projection (`@thaodangspace/argos-core/view`):
status labels/tones/glyphs, filters, `sortRuns`/`pendingGates`, `runView`/`groupRuns`/`panelView`,
`buildStepLog`/`buildRunLog`/`historyText`, `gateView`, the timestamp formatters, and
`parseStartForm`. The SvelteKit UI and `argos chart` import it, so a new status or history event is
one edit for every client. It imports only `rpc/contracts` — never the durable host, engine, adapters, or a Node
built-in (`test/view/purity.test.ts`).

**A step's attempt log carries its own program output.** `StepAttemptView` (from `attemptViews`)
adds `detail` (the one normalized reason line), `exitCode`, `streams` (the bounded `stdout`/
`stderr` tails), and `continues` (the attempt's own continue count, present only when it continued)
to each attempt, and `buildStepLog` renders them per attempt in one fixed order —
start line, end line with `: <detail>`, usage, `Continues: <n>`, then `stdout:`/`stderr:` labels
with their lines and no timestamp of their own — so `logText`, which "Copy step log" copies, carries
the tails and the count. Both
clients change at once: the web UI renders `buildStepLog`, and `argos status --json` publishes the
same fields through `StepAttemptSummary` (`argos status` also appends `(n continues)` to the step
line). An agent attempt never has `streams` and has a `detail`
only when its executor reports one (hc does; Paseo has none today), and a pre-change attempt renders
as before.

`view/graph.ts` is the graph renderer: `escapeMermaidLabel`/`mermaidNodeKey`/`renderMermaid`
(the diffable text form `argos chart` prints, `--run` classes included), `decorateGraph` (the pure
status join), and `layerGraph` (the integer, DOM-free geometry `RunGraph.svelte` draws as SVG). It
takes an already-projected `PlaybookGraph` and imports no `playbook/` module, so the web bundle
never picks up the loader; the projector is `playbook/graph.ts`.

**Time is the reader's, never UTC by default.** `format.ts` takes an optional IANA `timeZone`:
`undefined` means the runtime's own zone (the browser's, or the daemon's `TZ`), and an unknown id
falls back to it rather than throwing. The strings are built from
`Intl.DateTimeFormat.formatToParts` with an explicit `en-CA` and `hourCycle: h23`, so two clients in
two zones differ in the value and never in the shape (`2026-11-14 22:15 UTC` /
`2026-11-15 05:15 +07:00`; the offset is the zone's offset at that instant, DST included).
`runView`/`panelView`/`buildStepLog`/`buildRunLog`/`daySections` take the zone in their options bag
and hand it down, so `createdLabel`, `updatedLabel`, every log `timeLabel`, and every day key follow
one choice. `systemTimeZone`, `isTimeZone`, and `listTimeZones` (cached; `UTC` first, then
`Intl.supportedValuesOf`) are what a picker needs, and the formatters cache one `Intl` instance per
zone because a list row formats twice.

`view/list.ts` is the list model, and it draws the GitHub-Actions line: **time is the axis, a
workflow is a facet.** `RunListQuery` (`status` + optional `project`/`workflow`/`trigger`/`executor`),
`runMatchesQuery`/`filterRunViews`, `sortRunViews` (`start` = the timeline by `createdAt`, `activity`
= by `updatedAt`), `runFacets` (per-value inventory with active/failed counts over **every** run, and
a `live` flag: a facet is in use when one of its runs is active or its workflow id is passed as
`liveWorkflows` — the enabled schedules — so a sleeping nightly workflow is never "idle"),
`projectOf` (last `cwd` segment), `daySections` (reader-zone `Today`/`Yesterday`/`YYYY-MM-DD`, cut
by `formatDate` so a header never disagrees with the `3h ago` label under it, and `Yesterday` is a
calendar step, not 86 400 000 ms), and `scopeTitle`/`scopeSubtitle`.
`panelView` returns `list`/`days`/`facets`/`query`/`sort` beside the older `groups`, and its status
chips count **inside** the scope. `groups`/`groupRuns` are the CI-style grouping (the web list is
flat, `packages/web/src/lib/components/RunList.svelte`).

`packages/web` is deliberately outside the root `tsc -b` graph (Svelte files are not `tsc` inputs):
it typechecks with `svelte-kit sync && svelte-check` and builds with Vite/`adapter-static` under
base `/ui`. It pins its own `typescript@6.0.3` because SvelteKit/svelte-check peer on TS 6 while the
repository compiles with TS 7.0.2; its only core subpaths are `/rpc/contracts` and `/view`
(`test import graph in src/lib/import-graph.test.ts`). **The styling is shadcn-svelte, vendored, over
one CSS entry and no hand-written CSS.** The components under `src/lib/components/ui/` (`button`,
`badge`, `card`, `input`, `label`, `dialog`, `sonner`) are committed source Argos owns, fetched from
the shadcn-svelte 1.8.2 registry and adapted by exactly four substitutions: `$UTILS$.js` →
`#lib/utils`, no `@lucide/*` import (the dialog's close affordance is a `×` text button),
`mode-watcher`'s `mode` → an explicit `theme` prop, and no inline `style=`. Nothing else is rewritten
— `data-slot`, `cn()` calls, and class strings stay byte-identical, so a re-fetch is a diff — and
each `index.ts` header carries the one provenance line (`shadcn-svelte registry 1.8.2, fetched
2026-12-01`). `components.json` records the setup for a future `shadcn-svelte add` (`#lib` aliases,
`src/app.css`, base colour `stone`, CSS variables on); the CLI itself is never a dependency or part
of the build. `src/lib/utils.ts` exports the one `cn()` (`clsx` + `tailwind-merge`) the components
compose through. `tailwindcss` arrives through `@tailwindcss/vite` (the plugin runs before
`sveltekit()`), and `src/app.css` is the whole stylesheet: exactly two `@import`s (`tailwindcss`,
then `tw-animate-css`, whose `animate-in`/`zoom-in-95` the dialog names), one
`@custom-variant dark (&:where(.dark, .dark *))`, and exactly one each of `:root` (shadcn's `stone`
light block plus `--success`/`--warning`/`--info` and sonner's three `--normal-*` surfaces), `.dark` (the
dark block that swaps them), `@theme inline` (the `--color-*`/`--radius-*` aliases that turn the
variables into utilities), and `@layer base` (the border/outline reset and the body paint). The
tokens are the only palette and `.dark` swaps the variables, so a class name never changes with the
mode and `@theme inline` is what makes `.dark` reach every utility. `src/app.html` carries the one
attribute (`class="dark"`, the colour mode and the only thing `applyTheme` writes; the store is
`lib/state/theme.svelte.ts`) plus the favicon link, and its one static asset is the generated
`static/argos-logo.svg` (`npm run logo`, `generate-argos-logo.ts` at the repository root), which the
header draws as the brand mark and the shell names as the icon — one file, one accent, the same
`--info` blue as a live run. A tone becomes a class only through the
literal records in `lib/ui/tone.ts` (`TONE_TEXT`/`TONE_BG`/`TONE_BG_SOFT`/`TONE_BORDER`/`TONE_FILL`
plus `toneClass`, all semantic tokens — `text-muted-foreground`, `bg-info/15`, `bg-success`,
`border-destructive/40`, `fill-warning` — so one class serves both modes), and `data-tone` is the
test-facing contract: a `tone-{tone}` interpolation reaches the DOM in jsdom and is invisible to
Tailwind's scanner, so the class would be missing only in the production build. `lib/style-guard.test.ts`
keeps that closed — it fails on a `<style>` block, `style=`, or `style:` in any `src/**.svelte`, on
an interpolated class, on any `app.css` statement outside the two imports and the one variant, on a
fifth top-level block or a second `:root`/`.dark`/`@theme inline`/`@layer base` (the block set is
counted, not just listed), on a stale `STYLE_ALLOWLIST` entry, and on `{@html}`. Only two behaviour
escalations survive: `ui/dialog` is Bits UI (focus trap, Escape, scroll lock) and `ui/sonner` is
`svelte-sonner` behind `state/toasts.svelte.ts`. Native controls stay native (a `<select>`, an
`<input type="checkbox">`, `aria-current="step"`, `aria-pressed`); no Bits UI `Select`/`Checkbox`/
`Tabs`/`SegmentedControl`/`Table` is vendored. **The list's filter state lives in the URL**
(`?status=&project=&workflow=&trigger=&executor=&sort=`, parsed and serialized by
`src/lib/list-query.ts`), so a scope is shareable and the back button works; the page writes it with
`history.replaceState` and re-reads it on `popstate`. The scope rail
(`components/WorkflowRail.svelte`), the facet selects and order toggle
(`components/ListToolbar.svelte`) and the flat day-sectioned list (`components/RunList.svelte`) all
write that one state; the rail hides under 900 px, where the selects are the only way in. The rail
splits the inventory into **in use** (a live run, or a playbook with an enabled schedule, read from
`GET /schedules` through `api.listSchedules`) and **idle** (old one-off runs), keeps idle collapsed
while anything is in use, and offers `✕` per workflow: hiding is a **per-browser `localStorage`
preference** (`lib/state/hidden-workflows.ts`), so nothing is deleted and a hidden schedule keeps
firing. The server never learns about it, which is exactly why it is not called "archive".

**The gate inbox is one list over one shared runs stream.** `lib/gate-inbox.ts` is the pure,
web-local projection: `gateInbox(runs, { now, timeZone, deciding })` returns `GateInboxEntry[]`
oldest first (by `createdAt`, then run id, then gate id, so a re-render never reshuffles), each
entry joining `gateView()` to its run's playbook, project, trigger, executor, and step, with the
age clamped at `0` and formatted by a local `formatAge` that prints at most two units (`3d 4h`,
`3h 12m`, `2m`, `45s`) because the shared `formatDuration` stops at hours. It takes no
hidden-workflow input on purpose: the rail's `✕` hides a list row, never work that waits for a
person. The stream behind it is `lib/state/runs-hub.svelte.ts`: `RunsHub`/`RunsLease` over one
reference-counted `RunsStore`, with the singleton `runsHub` — `routes/+layout.svelte` holds the
**anchor** lease for the life of the app and renders `components/GateBadge.svelte` with
`pendingGates(runsHub.store.runs).length`, while the list, run, and `routes/gates/+page.svelte`
routes acquire a lease on mount and release it on teardown, so the app opens one SSE connection and
the badge, the list, and the inbox are one value. `RunsStore` loads the list from the SSE snapshot
on connect and reconnect. It falls back to `GET /runs` if no valid snapshot arrives within five
seconds, and an in-flight HTTP response cannot clobber a newer snapshot or run frame. `/ui/gates` renders
`components/GateInbox.svelte` (one `GateCard` per entry, one page-level `RunActions`, the title
`Gates · Argos`, and a 1 s ticker that runs only while an entry exists); a `GateCard`'s
`id`/`aria-labelledby` are `gate-<runId>-<gateId>`, because one page can hold the same `gateId` of
two runs.

**The timezone picker is the topbar's, and it is not URL state.**
`components/TimeZoneSelect.svelte` (options from `listTimeZones()`, Local first) writes
`state/timezone.svelte.ts`, one module store every page reads; the choice persists in this browser's
`localStorage` (`argos.ui.timezone`, empty = follow the browser) exactly like the theme and the
hidden list, because it is a *rendering* choice, not a *scope* — the URL answers "which runs", this
answers "which clock". The default is the browser's own zone, so a reader eight hours east of
Greenwich no longer sees UTC; `argos` never learns the zone, and nothing but the labels changes.

**The playbook editor is `/ui/playbooks`, the only screen that writes.** `?cwd=&file=` lives in the
URL (`src/lib/playbook-query.ts`, in the style of `list-query.ts`), the decisions live in the pure
`src/lib/playbook-editor.ts` (`isDirty`, `saveEligibility`, `issueList`, `lineForIssue`,
`conflictText`, `isWritablePlaybook`), and `routes/playbooks/+page.svelte` renders
`components/PlaybookRail.svelte` beside `components/PlaybookEditor.svelte`. Save is offered only for
a dirty, valid, writable buffer; `isWritablePlaybook` is a path-prefix check, while the server is
the enforcement point.

`packages/core/src/hc/` is the herdr-core adapter, exposed on `@thaodangspace/argos-core/hc`, never
from the package root: `port.ts` (the typed JSON-RPC surface and the one `kind` → Argos code table),
`client.ts` (**the only `node:net` user**; plain-mode JSON-RPC, request-id correlation, endpoint
chain, lazy connect), `catalog.ts` (`templates.list` → `hc/<template>` targets), `agent-step.ts`
(the `StepExecutor`), and `fake.ts` (the test-only deterministic port behind
`ARGOS_FAKE_EXECUTOR=hc`, file-backed when a `statePath` is given). Only `commands/serve.ts` may
import the subpath (`packages/cli/test/import-graph.test.ts`); `src/hc` imports the host's port and
the IR as **types** only, never Paseo, the engine, git, or RPC (`test/hc/isolation.test.ts`).

## Invariants

- **No LLM in control flow.** Readiness, transitions, loop limits, gates, retries, and timeouts are
  decided by the pure engine. A model only does the work inside a step.
- **One writer.** Only `argos serve` opens `$ARGOS_HOME/argos.sqlite`. The CLI and the web UI talk
  HTTP; a second live owner is refused with `storage_locked` naming `serve.pid`.
- **Loopback + token.** The server binds `127.0.0.1` and requires
  `Authorization: Bearer <token>`; tokens and secrets never reach the database or logs.
- **Stable codes.** Callers match on `ArgosError.code`, never on message text.
- **One view model.** Status labels/tones, grouping, the step log, and the history text live in
  `@thaodangspace/argos-core/view`; the web UI imports it, so a new status or history event is one
  edit for every client.
- **The substrate is frozen in the run.** A run resolves its executor once (request > schedule >
  playbook > server default, which is `hc` when its adapter registered and `paseo` otherwise) and
  stores the canonical id in `RunRecord.executor` (`paseo` omitted, so older records stay
  byte-identical). The child step commits the same id and looks it up in the
  registry, so a restart with a different `--default-executor` cannot move an in-flight run; an id
  the registry does not carry is `executor_unavailable` before any task, index entry, or worktree.
- **Same-commit mirrors.** Run/history documents are committed with the task checkpoint.
- **Definition freeze.** A run stores the fully resolved IR + hash and never reloads it. An edited
  definition continues through `argos fork`, which starts a **new** run carrying `forkedFrom`
  provenance and the parent's settled prefix; one run document always contains exactly the IR it
  ran, so a resume can never execute a definition the record does not hold.
- **Durable schedules.** A schedule is a document, not a task: one in-process timer only wakes a
  tick, and the fire's single commit (guards + deterministic run id) is what makes a fire happen
  exactly once.

## Commands (run from the repo root)

```sh
npm ci            # reproducible install from package-lock.json
npm test          # builds workspaces (tsc -b) then vitest over all projects; excludes e2e
npm run typecheck # tsc -b for src, then tsc --noEmit for every test/entry graph
npm run test:e2e  # builds, then the real-process SIGKILL/restart suite
npm run test:package # packs both tarballs, installs them in a temp fixture, runs the installed CLI
npm run test:perf # the wall-clock budget guard (ceilings + scaling ratios)
npm run bench     # perf benches for the engine, the loader, and the read model
npm run bench:report # the same run as one standalone HTML page (bench-report.html, gitignored)
npm run build     # tsc -b (emits dist/ for every workspace)
npm run build:ui  # SvelteKit build into packages/web/build (base /ui, static)
npm run check:ui  # svelte-kit sync + svelte-check for packages/web
npm run logo      # regenerate packages/web/static/argos-logo.svg (the UI brand mark + favicon)
npm run local:restart # rebuild CLI + UI, copy ui/, then restart the detached local `argos serve`
node -e "import('@thaodangspace/argos-core')"   # workspace-link check; requires a build first
node packages/cli/dist/index.js chart --format mermaid   # the playbook DAG; no server, no SQLite
node packages/cli/dist/index.js hc templates list   # installed hc template packs; no server, no SQLite
npm run version:check -- v0.1.0                 # release guard: tag must match every manifest
npm run version:bump -- patch                   # release switch: bump all manifests + lockfile
```

`npm test` stays fast and process-free. The E2E suite is deliberately a separate project
(`vitest.e2e.config.ts`, `packages/core/test/e2e/`) and CI runs it after the unit suite.
Targeted runs:

```sh
npx vitest run --project core packages/core/test/durable
npx vitest run --project core packages/core/test/paseo
npx vitest run --project core packages/core/test/hc
npx vitest run --project core packages/core/test/rpc
npx vitest run --project cli
npx vitest run --project web
npx vitest run --config vitest.e2e.config.ts
npx vitest run --config vitest.perf.config.ts
npx vitest bench --reporter=verbose packages/core/bench
```

Package `exports` point at `dist/`, so anything importing a sibling workspace needs a build.

## Benchmarks

`packages/core/bench/` measures the three hot paths that are ordinary deterministic code, so a
regression in them would be invisible to the behaviour suites: the reducer `next()` (every task
wake), `loadPlaybook` (every start and every fire), and the shared read model (`toRunSummary`,
`stepDetailSummaries`, `runView`/`panelView`, `buildStepLog`) that every client renders.
Fixtures come from `bench/support.ts` (fixed epoch, generated playbooks, no clock, no socket, no
SQLite), so a bench run describes Argos and not the machine's disk or daemon.

- **`npm run bench`** prints the tables. In this vitest version a benchmark is registered from the
test context (`test("…", async ({ bench }) => { await bench.compare(bench("…", fn), …); })`), not a
top-level `bench` import, and `--project` cannot filter a bench run (it re-registers each project as
`<name> (bench)`) — filter by file path instead. The default reporter prints benchmark tables only
on a TTY, hence `--reporter=verbose` in the script.
- **`npm run test:perf`** is the assertion layer (`vitest.perf.config.ts`,
`packages/core/test/perf/budget.test.ts`): generous absolute ceilings (~10× a reference laptop) plus
scaling ratios (10× steps ≤ 25× time for `stepSettled`, ≤ 15× for the summary projection, ≤ 12× for
the loader) so an accidental O(n²) fails on any machine. It is a separate project for the same
reason the E2E suite is: a wall clock is not reproducible, so `npm test` never gates on one. Raise a
specific ceiling only in the commit that deliberately costs more, and say why.
- **`npm run bench:report`** (`scripts/bench-report.mjs`) re-runs the benches through the JSON
reporter — the only one that carries the latency/throughput statistics — and writes one
self-contained `bench-report.html` (machine, commit, and vitest version in the header; one table plus
a relative-cost bar per group). It is a snapshot, never a gate: `--json=`/`--no-run` renders an
existing result, `--out=`, `--open`, and trailing vitest paths are supported.
- Both import the same builders, so a fixture change lands in the benches and the budget test at
once. `bench/**/*.ts` is typechecked with the test graph (`packages/core/tsconfig.test.json`) and is
not part of `tsc -b`. Reference numbers, the rationale per bench, and the caveats (module-getter
overhead, `mean` vs `p99`, what is deliberately not measured) live in [`docs/bench.md`](docs/bench.md).

## Publishing (npm)

Two workspaces are public on npm and one is not:

| Package | npm | Notes |
|---|---|---|
| `@thaodangspace/argos-core` | yes | the library; published first |
| `@thaodangspace/argos` | yes | the CLI, `bin: {"argos": "dist/index.js"}` |
| `@thaodangspace/argos-web` | no (`private`) | the SvelteKit UI; `packages/cli/scripts/copy-ui.mjs` copies its build into `packages/cli/ui`, which ships inside the CLI tarball |

The bare names `argos` and `argos-cli` are taken on npm by unrelated projects, which is why both
packages live under the `@thaodangspace` scope. `argos` remains the command name.

- **Lockstep versions.** The root (private), the two published packages, and the web UI share one
  version; the CLI and the web UI pin `@thaodangspace/argos-core` to exactly that version, because
  npm resolves a workspace by specifier + version. `scripts/bump-version.mjs`
  (`npm run version:bump -- 0.2.0|patch|minor|major`) moves all four manifests and both pins in
  one command and then runs `npm install --package-lock-only`, because the lockfile embeds the same
  versions and `npm ci` (the first release step) refuses a mismatch. `--dry-run` prints the plan and
  writes nothing.
- **Release guard.** `scripts/check-version.mjs` (`npm run version:check [-- vX.Y.Z]`) fails when a
  workspace drifts, when a published package is still `private` or `0.0.0`, when
  `publishConfig.access`/`engines.node`/`files`/`repository` is missing, when any workspace's
  `@thaodangspace/argos-core` pin is not the released version, or when the tag does not match. CI
  runs it on every push; the release workflow runs it again with the tag. The `GITHUB_REF_NAME`
  fallback applies only to a `refs/tags/` ref: a branch push (`main`) and a `pull_request` merge ref
  (`2/merge`) both set it too, and reading those as tags failed every run.
- **Release workflow.** `.github/workflows/release.yml` has two triggers and one publish path. A push
  to `main` (or a `v*` tag, or a `workflow_dispatch` with `dry_run`) first runs the `resolve` job:
  it rejects a tag that disagrees with `package.json`, rejects a commit outside `origin/main`, and
  probes npm (`npm view --prefer-online`) for **both** packages. Nothing on npm → the `publish` job
  runs everything (install, version guard with the tag, `npm test`, `npm run typecheck`, `npm
  audit --audit-level=high`, `npm run build:ui`, the `copy-ui.mjs` staging + `ui/index.html` check,
  `npm run test:package`, `npm run test:e2e`, an `id-token` availability preflight) and then
  publishes core before the CLI (`--provenance`; a `NPM_TOKEN` secret is used when one exists,
  otherwise npm 11 OIDC trusted publishing, and `--dry-run` when dispatched as one). Both versions are re-read from the registry, then the tag and the GitHub
  release are created with the tarballs npm actually published (integrity checked against
  `dist.integrity`). A version already on npm is a no-op, and a **half-published** release (core live,
  CLI missing) publishes only the missing side. `resolve` also probes `gh release view <tag>`: a
  missing tag/release is work even when both packages are already live, so a re-run (or a `v*` tag
  push) skips both publishes and only mints the tag and release — the repair path for a publish that
  landed while npm's read side lagged. A publish that fails prints the tail of npm's own
  debug log plus the trusted-publisher hint instead of only the bare exit code. `publish` sits
  behind the `npm-publish` environment, so a human approval sits between merge and publish; the
  no-op path never asks, because the probe is in `resolve` and `publish` is skipped outright.
  `npm run release:publish` is the same two publishes by hand.
- **A registry read lags behind a publish.** `0.1.3` published at 06:13 and only became readable at
  06:19, while the verify step's 12 × 15 s (3 min) window gave up at 06:16 and failed a release that
  had shipped — and the tag step, running seconds later, could not see the packages either, so no tag
  and no GitHub release were created. The window is now 10 minutes per package, the release step
  waits the same way for the asset it must attach (`readable()`), and the release is repairable by
  re-running the job because of the `release_missing` probe above.
- **A dry run cannot fail on an already-live version.** `npm publish --dry-run` still preflights
  the registry and answers `You cannot publish over the previously published versions`, so `resolve`
  publishes `core_published`/`cli_published` beside `publish_core`/`publish_cli`; a dispatched
  `dry_run` rehearses every gate and reports the live version as a no-op notice instead of failing
  the run. Verified against `@thaodangspace/argos@0.1.2`.
- **`npm run test:package` is the tarball smoke test** (`packages/cli/scripts/package-smoke.mjs`),
  run on every PR and before either publish. It packs both workspaces, asserts the file list and the
  absence of `src`/`test`/`node_modules`, installs the two tarballs into a throwaway fixture, and
  runs the installed CLI (`--help`, plus `chart --format json` through the installed core). It is
  what catches a tarball that packs but cannot run — a missing `ui/`, a bin without its exec bit, a
  `ui/build.json` built for another version — which the manifest assertions in `publish.test.ts`
  cannot. The CLI's exact core pin is satisfied from the local core tarball, so it needs no registry
  state for the version being released (verified with a version absent from npm).
- **The release switch is the version bump.** Merging an ordinary PR changes nothing on npm; merge a
  `npm run version:bump -- patch` commit (and the lockfile it rewrites) and CI publishes. `main` is
  protected, so the bump arrives through a PR.
- **What a tarball contains.** `files: ["dist", "!dist/.tsbuildinfo"]` plus `package.json`, the
  package's own `README.md`, and its own `LICENSE` (a copy of the repository licence — npm only
  packs what is inside the package directory; `packages/cli/test/publish.test.ts` keeps the copies
  byte-identical and the manifests publishable). `prepublishOnly: npm run build` builds that
  workspace, and `postbuild` chmods the bin entry from the script's own location, so it behaves the
  same from the root or from the workspace.
- **Node floor.** `engines.node` is `>=22.13`: `node:sqlite` exists from 22.5 but is only unflagged
  from 22.13, and `argos serve` is the one process that opens SQLite. The doctor check reports the
  same string.

## Storage layout and permissions

| Path | Mode | Purpose |
|---|---|---|
| `$ARGOS_HOME` | `0700` | default `~/.argos`; created/repaired on open and on serve |
| `$ARGOS_HOME/argos.sqlite` | `0600` | pi-durable SQLite; the single source of truth |
| `$ARGOS_HOME/token` | `0600` | 32 random bytes hex; created on first serve |
| `$ARGOS_HOME/serve.pid` | `0600` | single-writer pid file; dead pids are stale and replaced |
| `$ARGOS_HOME/worktrees/<runId>/` | — | isolated run checkouts; removed only by `argos worktree rm` / `argos worktree gc` (FR4) |
| `$ARGOS_HOME/fake-paseo.json` | `0600` | **test-only** fake agent snapshot |
| `$ARGOS_HOME/fake-paseo-launches.jsonl` | `0600` | **test-only** fake creation ledger (E2E) |
| `$ARGOS_HOME/fake-hc.json` | `0600` | **test-only** fake herdr-core terminal snapshot (state + labels) |
| `$ARGOS_HOME/fake-hc-launches.jsonl` | `0600` | **test-only** fake hc `terminal.run` ledger (E2E; `ARGOS_FAKE_HC_DIR` moves both) |
| `$ARGOS_HOME/rex/agents/<name>.json` | `0600` | a rex agent definition — the argv a `rex/<name>` target runs (written by `argos rex agents`) |
| `$ARGOS_HOME/rex/prompts/` | `0700` | **transient** `file`-mode step prompts (`<runId>.<stepId>.<attempt>.txt`, `0600`), removed on settle |
| `$ARGOS_HOME/fake-rex.json` | `0600` | **test-only** fake rex snapshot (sessions, blocks, labels, state) |
| `$ARGOS_HOME/fake-rex-launches.jsonl` | `0600` | **test-only** fake rex `session.new_block` ledger (E2E; `ARGOS_FAKE_REX_DIR` moves both) |

`ArgosHost.open({ home?, storage?, executor, executors?, defaultExecutor?, catalogs?, executorInfo?,
clock?, models? })` ensures the home, takes the pid file, opens the database, installs the `argos`
extension, and calls `resume()`; `close()` is idempotent and removes the pid file only when it still
names this process. A `storage` injection (`MemoryStorage`) skips the home/pid setup for fast tests
(and disables `argos db`, which needs the one file-backed connection).
`executor` stays the `paseo` entry so every existing call site and test is unchanged; `executors`
adds the other ids, `catalogs` gives each id its `TargetCatalog` (`paseo` still falls back to
`modelCatalog`), and `executorInfo` is the reachability/version/capability descriptor `GET /info`
publishes. A `defaultExecutor` the registry cannot run is `executor_unavailable` **before** the pid
file and database are touched; an absent one means the host's own fallback, `paseo` (the `executor`
option), and `argos serve` always passes its resolved choice explicitly.

## Database maintenance

`argos db` is the operator's cleanup surface, and it is a route family on `argos serve` rather than
a second process that opens SQLite (the one-writer rule). The host keeps the `SqliteDatabase` it
opened (`#db`), so stats, purge, and vacuum share the connection the tasks use; an injected
`MemoryStorage` has no path and answers `invalid_request`.

- **`argos db stats`** (`host.dbStats`) is read-only: file + WAL size, `page_size`/`page_count`/
  `freelist_count`/`journal_mode`, and row counts over pi-durable's tables. Document `kind` and
  `key_value` are **JSON-encoded** columns (`'"argos.run"'`), as is `tasks.kind`, so every query
  decodes with `json_extract(x, '$')`; `document_revisions.content` holds the value of a
  current-only document (the run record, the receipt `createdAt`).
- **`argos db purge`** retires terminal runs older than `--older-than` through the same
  `removeRun` path as `argos rm`, then reclaims what `removeRun` deliberately keeps: the terminal
  `tasks` rows (`json_extract(record, '$.input.runId')` names the run) and their `record_ids`
  claims. It also retires expired idempotency receipts. `--dry-run` reports the same counts
  (`countTasksForRuns`) and writes nothing; `--vacuum` compacts afterwards; worktrees are reported,
  never removed; a live run is `skipped: active`; a refused removal is `skipped` with its code.
  A seed receipt (`runId: ""`, created by a `tx.doc` read for a key that was already gone) is
  retired by `removeRun` itself, so it never becomes live garbage.
- **`argos db vacuum`** runs `VACUUM` and then `PRAGMA wal_checkpoint(TRUNCATE)` — in that order,
  because the rewrite goes through the WAL and only the checkpoint makes the on-disk total shrink.
- Nothing is scheduled: no timer, no retention policy, no automatic vacuum. Only terminal data
  older than an explicit window is touched.

## Task kinds and versions

| Task | Version | Phases |
|---|---|---|
| `argos.run` | 1 | `select → await → settle → gate → done` |
| `argos.step` | 1 | `locate → launch → await → collect` |
| `argos.script` | 1 | `prepare → run → collect` |
| `argos.delay` | 1 | `arm → wait` |
| `argos.worktree` | 1 | `create` |
| `argos.gate` | 1 | `await → decided` |

Checkpoints are discriminated unions of per-phase shapes (pi-durable narrows each handler with
`Extract<S, {phase: P}>`). The run task is conversation-owned by `argos.host`; step/script/gate
tasks are owned by their run task. Phase handlers must not depend on playbook content: the
definition is static and `migrate()` is the tool for a future shape change.

## Document kinds

| Kind | Key | Content |
|---|---|---|
| `argos.run` | `runId` | `{ taskId, record }` — the complete mirrored `RunRecord` |
| `argos.history` | `runId` | append-only `{ events: [...] }`, capped at 500 (oldest dropped) |
| `argos.gate` | `${runId}.${gateId}` | `{ status: pending\|decided, decision, comment, decidedBy, decidedVia, decidedAt, … }` |
| `argos.idempotency` | `clientRequestId` | replay cache for `POST /runs` and gate decisions, 24 h TTL |
| `argos.runs` | singleton | run-id index; listing never scans task records |
| `argos.schedule` | `<id>` | one schedule: playbook + `cwd` + `cron`/`tz`, `overlap`/`catchUp`/`keep`, `enabled`/`generation`, `nextFireAt`, `lastFire`, `liveRunId`, `runIds`, bounded `fires` |
| `argos.schedules` | singleton | schedule-id index — the roster every read and every fire commit consults |

Run and history are written in the same `runtime.commit()` as the task checkpoint. A commit that
only advances a phase may write an identical document (Chord stores no new revision); that is
expected. Gate ids are `<stepId>:<n>`, so `${runId}.${gateId}` cannot collide.

A schedule document is a complete value (`checkpointWhen: () => true`, like `argos.run`), read
through `hydrateScheduleDoc` so a hand-edited row is refused instead of fired. `argos.schedules`
is consulted **before** any schedule read: a document is only ever seeded for an id the index
lists, so a deleted schedule cannot be resurrected by a stale read. A fire's run task, mirror,
history, run-index entry **and** the schedule document (`lastFire`, `nextFireAt`, `liveRunId`,
`runIds`, `fires`) land in one commit.

The history event vocabulary lives in `src/history.ts` (`HISTORY_EVENT_TYPES`, shared with the
read model's schema): `run_started`, `select`, `dispatch`, `settle`, `gate`, `gate_decided`,
`finish`, `effect_skipped`, `task_error`, `after_queued`, `after_start`, `retry`, and
`script_repinned` (FR3.4 — one line per re-pinned script, `detail` = `<name>: <from> -> <to>`), and
`forked_from` (the first event after `run_started` on a forked run; `stepId` is the fork point and
`detail` = `<parentRunId>@<stepId>`; the hashes live in `RunRecord.forkedFrom`), and `continue`
(one line per same-agent send; `detail` = `outage -> <n>`, `at` = the send's own instant,
`attempt` = the step task's attempt, written
by the run task in the settle commit from the step receipt). Adding an event is
two edits, not one: the list in `src/history.ts` and the shared `historyText`/`historyTone`
switches in `view/step-log.ts` (the compiler requires the second).

## Error codes

Every deliberate failure is an `ArgosError` with one of these codes. The HTTP column is
`RPC_ERROR_STATUS` for the same code; CLI exit is `2` for validation codes
(`playbook_invalid`, `playbook_cycle`, `playbook_missing`, `model_unavailable`), `3` for
`unauthorized`/unreachable, and `1` otherwise.

| Code | When | HTTP |
|---|---|---|
| `playbook_invalid` | load/validate failure; message names file + step | 422 |
| `playbook_cycle` | dependency cycle or sub-playbook recursion | 422 |
| `playbook_missing` | unknown playbook id or unreadable file | 400 |
| `model_unavailable` | resolved `provider/model` absent from `providers.snapshot()` (or an `hc/<template>` absent from `templates.list`, or a `rex/<name>` with no `$ARGOS_HOME/rex/agents/<name>.json`); refused before any task. When **every** missing target starts with `hc/`, the message also says `; install it with \`argos hc templates install\``; a Paseo or `rex/` target's message is unchanged (a rex step whose catalog carries no agent refuses again in-step, naming `argos rex agents add`) | 422 |
| `executor_unavailable` | the resolved executor id is not registered (or a step declares `continue` and the adapter has no `continue` method; or an hc core reports `incompatible`/`unsupported_generation`/`needs_update`/`hc_missing`, or a rex welcome's `api_revision` is outside the built range); refused before any task | 422 |
| `executor_unreachable` | the hc or rex transport cannot connect/read/write (launch and poll both park to the step deadline; a launch retry keeps the request id) | 503 |
| `storage_locked` | another live process owns the home/SQLite (or host already closed) | 503 |
| `paseo_unreachable` | Paseo client cannot connect | 503 |
| `agent_missing` | agent archived/unknown after the one allowed handover (a rex block `not_found`/`method_not_found` is the same family) | 409 |
| `launch_uncertain` | crash window the substrate cannot resolve safely — the daemon cannot filter labels, or a rex label scan cannot run or matches two blocks; never blind-relaunch | 409 |
| `invalid_output` | schema-invalid step result after retries | 422 |
| `readonly_violation` | read-only step changed the working tree | 409 |
| `worktree_failed` | worktree creation/attachment failed | 409 |
| `worktree_base_dirty` | source checkout dirty before isolation | 409 |
| `provider_exhausted` | every fallback target quota-blocked | 503 |
| `gate_already_decided` | duplicate decision while the gate is active; names the winner | 409 |
| `gate_unknown` | unknown run/gate id, or a decision outside the gate's choices | 404 |
| `loop_limit` | reserved for the loop-limit gate contract; `max_loops` itself opens a gate, it is not an error | 409 |
| `step_failed` | step terminal failure (script non-zero exit, undeclared outcome, …) | 502 |
| `step_timeout` | step timeout after retries | 504 |
| `script_timeout` | script still running (or exiting 75) at its step deadline | 504 |
| `script_changed` | a pinned script was edited, moved, or deleted after the run started; no automatic retry | 409 |
| `concurrency_limit` | reserved for callers that enforce a playbook-level concurrency refusal; the engine parks extra steps as `ready` instead | 409 |
| `unauthorized` | missing/bad bearer token | 401 |
| `run_terminal` | write attempted on a finished run (e.g. deciding a gate afterwards) | 409 |
| `run_active` | a worktree operation named a run that has not finished (`worktree rm`/`gc`) | 409 |
| `invalid_request` | malformed/strict-body request, bad input coercion, body > 1 MiB, or a `cwd` that is not an absolute existing directory | 400 |
| `run_unknown` | `GET /runs/:id` for an unknown run | 404 |
| `step_unknown` | `POST /runs/:id/retry` for an unknown step | 404 |
| `schedule_unknown` | unknown schedule id (index read, show/edit/pause/resume/run/rm) | 404 |
| `schedule_exists` | `POST /schedules` / `argos schedule add` for an id already in the index | 409 |
| `definition_conflict` | a fork's reloaded definition differs outside the set the fork re-runs, or changes `inputs`/`isolation`/`after`/the step set; `issues` names the surfaces and step ids | 409 |
| `playbook_conflict` | `PUT /playbooks/file` with a `baseSha256` the file no longer has; `details.reason` is `changed` or `deleted`, and nothing is written | 409 |

Protocol-only responses (`not_found`, `method_not_allowed`, `internal_error`) are not
`ArgosErrorCode`s; unknown codes map to HTTP 500.

**Rex adds no codes.** Every Rex failure maps through the one table in `src/rex/port.ts`:
`bad_request`/`invalid_params` → `invalid_request`; `session_not_found`/`not_found`/
`method_not_found` → the handover family (`agent_missing` after the one relaunch); a transport
failure → `executor_unreachable`; a welcome outside `api_revision` 1–24 → `executor_unavailable`;
and every other Rex code → `step_failed`. The Rex code string and message never reach
`ArgosError.code` or the database.

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `ARGOS_HOME` | `~/.argos` | state directory (`0700`); DB `argos.sqlite`, `token`, `serve.pid` |
| `ARGOS_PORT` | `7676` | `argos serve` port on `127.0.0.1`; `0` picks a free port |
| `ARGOS_UI_DIR` | `<cli package>/ui` | the built SvelteKit UI `argos serve` hosts under `/ui`; empty disables the UI, unset uses the copied build |
| `ARGOS_EXECUTOR` | `hc` when registered, else `paseo` | `argos serve` default substrate; `--default-executor` wins |
| `ARGOS_REX_SERVER` | the platform default | rex control endpoint: `unix://`, `npipe://`, `tcp://`, `http(s)://` (read only by `src/rex/client.ts`); `REX_SERVER` is consulted next |
| `ARGOS_PASEO_URL` | `ws://127.0.0.1:6767/ws` | Paseo daemon URL (read only by `src/paseo/client.ts`) |
| `ARGOS_PASEO_PASSWORD` | (unset) | daemon password; never logged, redacted from errors |
| `ARGOS_FAKE_PASEO` | (unset) | **test-only** `1` = deterministic executor for `argos serve` |
| `ARGOS_FAKE_PASEO_DIR` | `$ARGOS_HOME` | **test-only** fake state directory |
| `ARGOS_FAKE_PASEO_BLOCK_STEP` | (unset) | **test-only** step id whose fake agents report `running` until released |
| `ARGOS_FAKE_PASEO_RELEASE_FILE` | (unset) | **test-only** file whose appearance releases the blocked step (checked on every status poll) |
| `ARGOS_FAKE_PASEO_OUTAGE_STEP` | (unset) | **test-only** step id whose fake agent reports one provider outage (`continueReason: "outage"`, with usage) before succeeding |
| `ARGOS_FAKE_PASEO_OUTAGE_TIMES` | `1` | **test-only** how many outages `ARGOS_FAKE_PASEO_OUTAGE_STEP` reports (0 disables it) |
| `ARGOS_FAKE_EXECUTOR` | (unset) | **test-only** `hc` or `rex` = register that deterministic port instead of probing a core/server |
| `ARGOS_FAKE_HC_DIR` | `$ARGOS_HOME` | **test-only** fake hc state directory (`fake-hc.json`, `fake-hc-launches.jsonl`) |
| `ARGOS_FAKE_HC_BLOCK_STEP` | (unset) | **test-only** step id whose fake hc terminal reports `working` until released |
| `ARGOS_FAKE_HC_RELEASE_FILE` | (unset) | **test-only** file whose appearance releases the blocked hc step (checked on every poll) |
| `ARGOS_FAKE_REX_DIR` | `$ARGOS_HOME` | **test-only** fake rex state directory (`fake-rex.json`, `fake-rex-launches.jsonl`) |
| `ARGOS_FAKE_REX_BLOCK_STEP` | (unset) | **test-only** step id whose fake rex block reports `working` until released |
| `ARGOS_FAKE_REX_RELEASE_FILE` | (unset) | **test-only** file whose appearance releases the blocked rex step (checked on every poll) |

Never use `ARGOS_FAKE_PASEO*`, `ARGOS_FAKE_EXECUTOR`, `ARGOS_FAKE_HC_*`, or `ARGOS_FAKE_REX_*` for
real work: they create no real agents, terminals, or blocks and report deterministic success. The
hc socket itself is selected by hc's own `HC_SOCKET`/`HC_SESSION` (read only by
`src/hc/client.ts`), and the rex endpoint by `ARGOS_REX_SERVER`/`REX_SERVER` (read only by
`src/rex/client.ts`).

## Playbook layer

`packages/core/src/playbook/` is the compatibility contract: `schema.ts` (zod raw YAML),
`load.ts` (discovery + read-only pipeline), `resolve.ts` (agent precedence, input wiring,
condition/transition normalization), `expand.ts` (sub-playbooks), `validate.ts` (graph checks),
`hash.ts` (canonical JSON + sha256), `diff.ts` (the pure IR diff a fork's applicability guard uses),
`ir.ts` (the frozen JSON IR the rest of Argos consumes), and `graph.ts` (`buildPlaybookGraph`, the
one structural projection: nodes, edges, entry, terminals). `graph.ts` is a **read-only consumer** of
the IR — it never adds a key, never touches the hash, and its contract lives in `rpc/contracts.ts`
(imported as types only, so there is no cycle).

- Discovery: `.argos/playbooks/*.yaml` then `.paseo/plugins/playbooks/*.yaml` (same fallback for
  `roles/`, `defaults/main.yaml`, `scripts/`); playbook id = filename. An optional `home`
  (`loadPlaybook(repoDir, id, { home })`, and the same last argument on `discoverPlaybooks`,
  `discoverRoles`, `discoverScripts`, `defaultsFile`) also searches `<home>/playbooks`,
  `<home>/roles`, `<home>/defaults/main.yaml`, and `<home>/scripts`. Playbooks, defaults, and
  scripts stay repository-first: the repo copy wins an id collision and the first existing defaults
  file wins whole-file (no per-field merge). **Roles are root-local (FR8)**: a home playbook
  resolves `<home>/roles` then the repository roots, a repository playbook the reverse, and every
  sub-playbook uses the family of its own file; one IR that resolves a role id to different
  content fails `playbook_invalid` naming both role files (identical copies merge silently).
  Omitting `home` keeps discovery repo-only. `POST /runs` passes the host home and
  `argos validate` passes `--home` (else `ARGOS_HOME`, else `~/.argos`); a script step carries it as
  `ScriptTaskInput.scriptHome` and still executes in the run cwd/worktree, never in the home.
  `loadPlaybook(repoDir, id)` returns a deep-frozen `PlaybookIR` with `hash`; it never writes.
- Substrate (FR4, executor spec): `executor:` is accepted at the playbook top level, in
  `defaults.executor`, and in the repository `defaults/main.yaml`; precedence is top level >
  defaults > `defaults/main.yaml`, and an unknown value is `playbook_invalid` naming the file (never
  the step). `herdr`/`herdr-core`/`hc` normalize to `hc`. **Absent = the server default; present =
  the declared id**, `paseo` included — so `executor: paseo` on a server started with
  `--default-executor hc` runs on Paseo, and its IR hash differs from a file that names nothing. An
  absent key adds nothing to the IR, so every existing playbook hash is unchanged. A sub-playbook's
  own `executor:` is dropped (its steps run on the parent's substrate) and `loadPlaybook` reports it
  as the `executor_ignored` warning.
- Aliases normalized: `poll_ms` | `pollMs` | `poll` → `pollMs` (D3 defaults 3000/2000/5000);
  `mode` | `mode_id` → `modeId`; `playbook: {name}` | `playbook: <id>` | `use: <id>` → sub-playbook;
  flat `gate`/`choices`/`script` and paseo block forms both load; `goto` accepts a bare id with
  sibling `max_loops` or `{target, max_loops}`.
- Strict keys (FR1): the playbook, a step, and an input/output definition are `z.strictObject`, so
  a typo is `playbook_invalid` naming the step (also under `after[n].steps[m]`), with every issue
  (up to 20) in `ArgosError.issues`. Upstream-only keys stay declared as `z.unknown().optional()`
  (step `handoff`, `queue`, `settle`, `silence`, `archive_agents`; playbook `hidden`, `manager`,
  `workspace`, `next`, `singleton`) and never reach the IR. The origin of a file decides the
  unknown-key rule: `argos` and `home` fail, and a `.paseo/plugins/playbooks/` file whose **only**
  issues are unknown keys loads with one `unknown_key` warning per key (any other issue fails).
- Warnings sink (FR7): `loadPlaybook(repoDir, id, { warnings })` appends `LoadWarning`
  `{file, stepId, code, message}`; `ResolveContext` carries `origin` and `warn`. Warnings never
  change the IR or `hash`, and messages never contain YAML values — only keys, ids, and paths.
  `role_shadowed` (a resolved role id exists in both families with different content),
  `playbook_shadowed` (a repository playbook hides a home playbook with the same id), and
  `executor_ignored` (a sub-playbook declares `executor:`, which is dropped because the parent's
  substrate governs) are emitted only when the sink is present; identical role copies are silent.
  `argos validate` prints them after the errors and exits 0 when there are only warnings.
- Buffer source (FR7, editor): `LoadOptions.source = { file, text }` validates `text` as if it were
  the bytes of `source.file` — the path identity (file family, origin, role family, the `.paseo`
  unknown-key rule) stays real, so the verdict for a buffer equals the verdict for the same bytes on
  disk. It adds no key to the IR and moves no hash, and an absent `source` leaves every existing
  caller unchanged.
- Errors are `ArgosError` with the plan's stable code; loader/validator failures are
  `playbook_invalid`, `playbook_cycle`, or `playbook_missing` and always name file + step
  (`details.issues` carries the per-issue `{path, stepId?, message}` list).
- Golden compat fixtures live in `packages/core/test/fixtures/compat/` (copied from
  `lerenn/paseo-playbooks`, MIT; see `test/fixtures/ATTRIBUTION.md`). Alias, invalid, sub-playbook,
  precedence, `when`/`branch`, and discovery fixtures sit next to them. `docs/compat.md` lists
  every divergence with its fixture/test.

## Pure engine

`packages/core/src/engine/` is the pure decision layer: no I/O, no timers, no durable or Paseo
imports. `purity.test.ts` enforces the import graph. Consumers use the barrel
(`import { next, createRunRecord, hydrateRunRecord } from "@thaodangspace/argos-core/engine"`).

```ts
next(record: RunRecord, event: EngineEvent): { record: RunRecord; effects: readonly Effect[] }
```

- `RunRecord` is the whole checkpoint: frozen IR + inputs + step/gate/loop state, plus the optional
  additive `scripts` map (`Record<name, { path, sha256 }>`, FR3 pinning; absent when the playbook
  has no script step and on a record written before pinning — hydration of old JSON is unchanged),
  the optional additive `trigger` (`{kind: "schedule", scheduleId, fireAt, reason}`, FR8.1;
  absent on a manual run, so old records and JSON stay byte-identical), the optional additive
  `forkedFrom` (`{runId, stepId, fromHash, toHash}`; only `forkRun` sets it, so a normally started
  run omits the key), and the optional additive `executor` (`"paseo" | "hc"`; written only when it
  is **not** `paseo`, and an absent key hydrates as `paseo`, so every older record and golden stays
  byte-identical).
  `createRunRecord` starts every step `pending`; `hydrateRunRecord` validates strictly and returns
  the input untouched, so `JSON.stringify(hydrate(json)) === json`.
- Run statuses: `pending | running | waiting | completed | failed | cancelled` (`waiting` = a gate
  is pending and nothing else runs). Step statuses: `pending | ready | running | waiting |
  completed | failed | skipped` (`ready` = eligible but held by `concurrency`; `waiting` = parked
  on a gate).
- Events: `tick`, `stepAttemptStarted`, `stepSettled`, `gateDecided`, `cancel`; all accept an
  optional `now`, and the record's `updatedAt` is the event time, never the wall clock.
- Effects: `dispatchStep`, `openGate`, `finishRun`, `startAfterTask`, `decisionRejected`,
  `scheduleWake`. The reducer never performs them.
- Usage aggregation (FR26) is pure and lives in `engine/usage.ts`: `attemptUsage(attempts)` and
  `aggregateUsage(sources)` sum counters, keep the peak of the gauges
  (`USAGE_GAUGE_KEYS`: `contextWindowUsedTokens`, `contextWindowMaxTokens`), skip non-finite
  readings, sort keys, and return `undefined` when nothing was reported (the key then stays absent
  rather than becoming `{}`). A provider counter Argos has never seen is treated as additive.
- Readiness: a step is ready when it is `pending`/`ready`, every `needs` dependency is completed
  or skipped, `notBefore <= now`, and `when` holds. Steps whose dependencies are satisfied but
  `when` is false are skipped (and do not block). Conditions read
  `steps.<id>.outputs.<name>`, `steps.<id>.outcome`, `steps.<id>.status`, and
  `playbook.inputs.<name>` / `inputs.<name>`; operands are scalar equality, array membership, or
  `{empty: true|false}`. No LLM is consulted.
- `on` mapping: `complete` completes; `end` finishes the run with an optional outcome; `fail`
  fails step + run with `step_failed`; `goto` re-queues the target; `ask` opens a gate. An outcome
  without an `on` entry is a plain `complete`; an undeclared outcome is a runtime `step_failed`.
  A `fail`/executor error bypasses outcome routing.
- `goto` resets the target and every transitively downstream step; outputs and attempts are kept;
  `outcome`/`errorCode`/feedback are cleared. Feedback from the settle or gate comment lands on the
  re-queued roots as `StepRecord.feedback` for `{{ feedback }}`.
- Loops: edge label `<source>-><declaredTarget>` (e.g. `review->fix`); `loops[edge]` counts
  traversals, `loopAllowance[edge]` counts human grants. `max_loops: 2` allows exactly two
  returns; the next attempt opens a loop-limit gate. Approve adds one allowance and traverses;
  reject fails the step with `step_failed`. Absent `max_loops` = unlimited.
- Gate ids: `<stepId>:<n>`, 1-based per step; step and loop-limit gates share the counter. The
  loop gate's `edge` names the edge. A decision outside the choices is `gate_unknown`; duplicates
  emit `decisionRejected` without touching the record.
- `decideGate(record, request)` is the pure decision entry point; the host uses it before writing
  anything. It rejects unknown gates (`gate_unknown`), duplicates (`gate_already_decided` naming
  the winner), and finished runs (`run_terminal`).
- Timeouts: per-step `timeout` (default 30m) resolved at use time (number ms, duration string, or
  whole-value `{{ inputs.t }}`); timed-out attempts retry per `retries` with deterministic
  1s/2s/4s… backoff capped at 60s; otherwise `step_timeout`. `RunRecord.deadline` is absolute and
  fails the run immediately.
- Main loop: on every event, skip `when:false`, settle branch steps, open gate steps, then
  dispatch ready non-gate steps in IR order up to `concurrency` running steps; over-cap steps are
  `ready`. When all main steps are terminal the run finishes (`completed`, or `failed` if a step
  failed). `auto` after-tasks start once and never change `run.status`; `manual` stay pending.
- Attempt history is not capped in the checkpoint (the bounded history document is capped at 500).
  Outputs are append/overwrite only.
- The calendar lives outside the engine: `schedule/next.ts` (`parseScheduleSpec`, `nextFireAfter`,
  `dueFireTimes`) needs `Date`, which `purity.test.ts` bans. It is otherwise pure — no timer, no
  clock read — and its fixed-epoch tests (DST included) are the whole contract.

## Durable host

`packages/core/src/durable/` is the only importer of `@earendil-works/*` (and `src/git/`). The
public surface is the `@thaodangspace/argos-core/durable` subpath; it is deliberately **not** re-exported from
the package root so the CLI and the web UI cannot open SQLite by accident.

**Executor registry (executor spec FR1–FR7).** `ArgosHost` holds `#executors` (`paseo` from the
`executor` option plus every registered id), `#defaultExecutor`, and one `TargetCatalog` per id.
`#resolveExecutorId` applies request > schedule > playbook > default and stores the canonical id in
the run record (`#defaultExecutor` is the operator's choice — or `PREFERRED_EXECUTOR_ID` when its
adapter registered — passed by `argos serve`; a bare host falls back to `paseo`); `#catalogFor(id)`
drives the existing `model_unavailable` check, so an
`hc/<template>` missing from `templates.list`, or a `rex/<name>` with no agent definition, is
refused exactly like an unknown `provider/model`.
The id threads to `argos.step` (`StepTaskInput.executor`, committed by `locate`), which resolves
`registry[checkpoint.executor ?? "paseo"]`; an unregistered id there settles the step as a failed
task with `executor_unavailable` (a step failure, never a task crash). A retry clone keeps the
record's executor (same `runId`), an after-task child copies it (`planAfterRun`), and `forkRun`
inherits and re-validates it.

`ArgosHost` (`host.ts`) owns one SQLite file. `startRun({ ir, inputs, cwd, worktree?, deadline?,
id?, executor? })` returns `{ runId, taskId }`, and `forkRun(runId, stepId, { home?, id? })` returns the same
shape for a **new** run that re-loads the definition and inherits the parent's settled prefix
(`definition_conflict` when the edit escapes `downstreamClosure(parentIr, [stepId])`). `startRun` is
the public front of two halves: `#prepareRun` (the
model check, the idempotency fast path, the run id, script pins, the worktree, the record — it
never writes) and `#commitRun` (task + mirror + history + run index + idempotency receipt, inside
the caller's commit). `runId` is a dependency-free ULID, unless a caller supplies one — a schedule
fire does (its deterministic id); `taskId` is pi-durable's numeric task id stringified at the
boundary. The half pair is exposed to the scheduler only, as `RunStartPort`
(`prepare`/`commitInTx`/`dryCheck`/`resume`/`root`), so a fire can write the run **and** its
schedule marker in one commit. `checkRunStart` is the `dryCheck` front used by
`argos schedule add|edit`: every prepare step (model check, script pins, worktree dirtiness, the
record shape) and no task, index entry, worktree, or run. The run task is conversation-owned by
the root conversation (D5) and the initial mirror is written in the same commit.
`resume()`/`close()`/`getRun`/`getHistory`/`getTaskRecord`/`inspect` are the read/lifecycle
surface; `open` and `startRun` both resume so scheduling never depends on the caller. `open` also
registers an optional `onScheduleFire` listener **before** the first scheduler tick (so a catch-up
fire during startup is still announced), loads the schedule cache, queues tick one, arms the one
timer, and `close()` disarms it and waits for an in-flight fire.

`models` (D6) is a Proxy stub: `Harness.open` reads `getAuth` once, so the property returns a
function that throws when **called**; `has` reports `false`. The engine never asks for a model,
and no `pi.generation` task may ever appear in `inspect()`.

The modules follow the responsibilities: `host.ts` (run lifecycle and the schedule methods),
`host-models.ts` (the D6 stub), `pid.ts` (single-writer pid file and database modes),
`host-types.ts` (public option/result types, `RunStartPort`, `ScheduleRunPort`, the fire-event
shape), `db.ts` (database maintenance: stats queries, purge selection, task-row reclamation,
`vacuum`), `run-request.ts` (`resolveRunRequest` — the shared `cwd` validate → `loadPlaybook` →
`prepareInputs` front half of `POST /runs` and every fire), `schedule-docs.ts` (both document
families, hydration, `scheduleRunId`, the bounded `fires`/`runIds` pushes), and `schedules.ts`
(`ScheduleRunner`: registry CRUD, the one timer, tick/fire/run-now, retention). The `argos.run`
task keeps its definition in `tasks/run.ts` and spreads the rest over
`run-checkpoint.ts` (checkpoint shape, schema, `hydrateRunCheckpoint`), `run-events.ts`
(child-outcome → engine events, history), `run-plan.ts` (effects → next state, child inputs), and
`run-recovery.ts` (`guarded`); `tasks/after.ts` also owns `plannedAfterTasks` and
`createAfterRunTask`.

### Tasks

```ts
argos.run  v1: "select" | "await" | "settle" | "gate" | "done"
  { phase, record, childTasks, dispatched, awaiting, settles,
    gateTasks, gateSettles, afterTasks, finished? }

argos.step v1: "locate" | "launch" | "await" | "collect"
  { phase, requestId, attempt, label, deadlineAt, polls,
    agentId?, target?, executor?, launchedAt?, status?, errorCode?,
    launchAttempted, launchFailures?, launchErrorCode?, handoverAttempted?,
    continues?, continueReason?, continueObservedRunning?, continueAt?,
    exhausted, snapshotBefore?, readonlyViolation?, detail? }

argos.script v1: "prepare" | "run" | "collect"
  { phase, attempt, runs, deadlineAt, scriptPath?, exitCode?, signal?,
    stdout?, stderr?, lastRunAt?, detail?, errorCode?,
    snapshotBefore?, readonlyViolation? }

argos.delay v1: "arm" | "wait"
  { phase, attempt } | { phase: "wait", attempt, armedAt, until }

argos.gate v1: "await" | "decided"
  { phase, gateId, runId, stepId, kind, edge?, question, choices, seenAt,
    decision?, comment?, decidedBy?, decidedVia?, decidedAt? }
```

`argos.script` input: `{ runId, stepId, attempt, requestId, cwd, scriptRoot, scriptHome?,
script, pin?, env, pollMs, timeoutMs, outputs, outcomes, readonly? }`. `pin` is the
`{ path, sha256 }` pair from `RunRecord.scripts`; it is absent only on a record written before
pinning existed (FR3.6), and then `prepare` resolves the file as before.

`select` feeds `next(record, {type:"tick"})`, creates one child per effect in the same commit as
the mirror/history, then commits `waiting { on: childIds, policy: "allSettled" }`. `await` maps
child outcomes to `stepSettled`/`gateDecided`; `settle` applies them through `next()`. `gate` is
the recovery path: a pending gate with no live child gets a fresh `argos.gate` child with the same
id. `done` creates `auto` after-task children and commits the terminal outcome.

`argos.step`:

1. `locate` commits `{ requestId, label, attempt, deadlineAt, executor }` before any executor call
   (and the read-only snapshot, if `readonly`); the id selects the registry entry, so a restart
   resumes on the frozen substrate.
2. `launch` commits `launchAttempted` **before** the executor call, calls `launch()` (adopt by
   `requestId`, never create twice), and commits `agentId`. A transient refusal parks the step and
   re-enters this phase with the same intent ("Retries/timeouts deviation" below).
3. `await` calls `status()` and parks in `sleeping { until: now + pollMs }` while running (D3 step
   default 3000). The first call happens on entry, then on every wake. A `done` status carrying
   `continueReason: "outage"` and a `continue: { max }` policy *continues the same agent* instead
   of settling the attempt: the step commits `continues` (`n + 1`), `continueObservedRunning:
   false`, and the send's instant in `continueAt` **before** calling `executor.continue`, then
   parks; a `running` poll sets `continueObservedRunning: true`, and a later continue needs it, so
   a dead send cannot burn the budget. A thrown `paseo_unreachable`/`executor_unreachable` parks
   **without spending the budget** — the pre-send checkpoint is committed, so the resend reuses the
   same `<requestId>#<n>`, which the daemon dedupes by `messageId` + text — while a crash fires no
   catch and still loses one send. Every other throw settles the attempt. `attempt`, `requestId`,
   `agentId`, `label`, `deadlineAt`, and `retries` never move, so a continue is not a retry.
4. `collect` optionally calls `collect()`, normalizes outputs to scalars (`invalid_output` on a
   non-scalar), applies the readonly comparison, and commits a terminal completed task carrying
   `{ stepId, attempt, requestId, outcome?, outputs?, errorCode?, agentId?, target?, usage?,
   continues?: [{n, at}] }`. A failed step is a completed task with an `errorCode`. The receipt's
   `continues` list is numbers only and bounded at 10, with `n` the send's position in the step's
   ledger; the run task turns it into one `continue` history event per entry in the settle commit
   (the step task never writes the run's history), and the engine stores the count as
   `AttemptRecord.continues` (absent when zero) for the read model.

`continues` on the `argos.step` checkpoint is the **current local attempt's** continue budget, while
`continueAt` is the send ledger of the step's whole attempt chain (numbers only, 1-based position).
A local retry resets the budget — a retry is a fresh attempt with a fresh budget — and deliberately
keeps the ledger, so a send that already happened still reaches the history and the count.

Errors are explicit: `startAfterTask` is recorded as `after_queued` and executed by `done`;
`decisionRejected` is logged as `effect_skipped` (the host validates first, so it is a bug
signal); `scheduleWake` narrows the next poll. A phase that throws commits a cancelled, mirrored
run plus a `task_error` history event and a failed task outcome, so a run is never abandoned
without a terminal state.

**Retries/timeouts deviation.** The run task is parked in `waiting` and does not tick, so per-step
`timeout`/`retries` are enforced inside `argos.step`: a poll after `deadlineAt` either relaunches
with a fresh attempt/request id after backoff, or collects `step_timeout`. The run record records
one dispatch attempt per child task; local attempts are visible in the step checkpoint/history.
The first local attempt keeps the engine's `argos:<runId>:<stepId>:<n>` request id; a local retry
gets `<n>.<k>`, so a later dispatch (loop, `argos retry`, gate rerun) can never reuse the request id
of a finished retry agent.

A **transient executor outage at launch** (`paseo_unreachable`, `executor_unreachable`) is the one
failure this backoff does not retry an attempt for: nothing ran, so the step parks and re-enters
`launch` with the same `requestId` and `launchAttempted: true` (an agent or hc terminal a lost reply
created is adopted; a daemon that cannot filter labels refuses `launch_uncertain` instead of risking
a duplicate), `retries` is untouched, and the step `timeout` is the only cap. At the deadline the
step fails with the transient code, never `step_timeout`, and the receipt's `detail` reads `launch
failed <n> time(s); last: <code>; step deadline reached`; the checkpoint keeps `launchFailures` and
drops `launchErrorCode` once a retry succeeds. Every other launch code stays terminal on the first
throw, and a `launch()` that hangs without throwing is still unbounded — only a thrown transient
failure parks.

A step that declares `continue: { max }` re-enters its **own** agent session after the adapter
reports a provider outage (`continueReason: "outage"`), instead of settling the failed attempt: at
most `max` sends (1..10, default 2), one `requestId`/`agentId`/attempt, and one `continue` history
event per send. The step commits the counter, the observation flag, and the send's instant **before**
calling `executor.continue` (the `launchAttempted` pattern), so a crash loses one send and never
prompts a live agent twice; a repeated outage without a `running` poll in between does not consume
the budget. A **transient throw** from the send parks without spending the budget: the pre-send
checkpoint is committed and the resend reuses the same `<requestId>#<n>`, deduped by the daemon,
while a crash still loses one send. The send ledger is carried across a local retry while the budget
resets, so "one history event per send" holds for the whole attempt chain. A continue never extends
`deadlineAt` and never consumes `retries`; a spent budget, an
absent `continueReason`, or a substrate that cannot continue falls back to today's retry and
`step_failed` path. The IR keeps `continue` only when the key is present (canonical `{ max }`,
default 2), so a playbook without it keeps its bytes and hash; the key is refused on a
`gate`/`script`/`delay` step at load time (`playbook_invalid` naming the step and the key), and a
substrate without a `continue` method is refused `executor_unavailable` **before any task, index
entry, or worktree** at every path that creates one: `#prepareRun` (so `argos schedule add|edit`'s
dry check inherits it, and its scan of `ir.after` covers the `auto` after-task children the run
task's `done` phase creates), `forkRun`, `retryStep`, and `startAfterTask` (the manual path).

### Gates and after-tasks

`openGate` creates one `argos.gate` child and the pending document in the same commit, then the
run waits on it. `await` re-reads the document and parks in `sleeping` for `GATE_POLL_MS` (2000,
`durable/context.ts`) while pending; `decided` commits a terminal task whose result is
`{ runId, gateId, decision, comment?, decidedBy?, decidedVia?, decidedAt }`. A restart resumes the
same gate id — nothing is renumbered.

`ArgosHost.decideGate(runId, gateId, decision, {comment?, decidedBy?, decidedVia?})` reads the run
record and writes the document inside **one** `root.commit()`; the first writer wins. Codes:
`gate_unknown` (unknown run/gate id or out-of-choice decision), `gate_already_decided` (names the
winner), `run_terminal` (finished run). The gate child maps the result to `gateDecided`, so the
reducer applies it:

- `step` gate: the decision id is the step outcome, routed through `on`;
- `ask` gate: the chosen choice's `outcome`/`goto` (default: the ask target);
- `loop_limit` gate: `approve` adds exactly one allowance for the edge and re-fires it; anything
  else fails the step with `step_failed`.

The decision comment becomes `StepRecord.feedback` on the re-queued roots (rendered into the next
prompt and passed as `LaunchInput.feedback`).

`after[id]` starts `pending`. When the main graph is terminal, `auto` entries become `running` and
`startAfterTask` fires; the run's `done` phase creates one `argos.run` child per entry with a
scoped IR (`<playbookId>/<afterId>`, fresh content hash) and only then commits the parent's
terminal outcome. `manual` entries stay pending until `ArgosHost.startAfterTask(runId, afterId)`
(no HTTP route in v1; see limitations). An after-task never changes the parent's `run.status`:
the parent mirror's `after[id]` is host-owned bookkeeping.

### Schedules

`ScheduleRunner` (`durable/schedules.ts`) is the registry and the one timer. A schedule is a
document (never a task), so editing, pausing, and running it now are ordinary commits rather than
abort/re-create of a sleeping task; `croner` only answers "when is the next fire time"
(`schedule/next.ts`), and `model.ts` holds the zod-only values (`catchUp` `"all"`/ms/`<n><unit>`,
`keep` 1..1,000/"all", the 50-entry fire log, 100 schedules).

- `add` settles the id (default: the playbook id, which must match
  `^[a-z0-9][a-z0-9-]{0,63}$`; a 101st schedule is `invalid_request`, a duplicate id
  `schedule_exists`), validates `cron` (five fields or `@hourly|@daily|@weekly|@monthly|@yearly`;
  `@reboot` and a seconds field are `invalid_request`) and `tz` (whatever `Intl` accepts; default
  the server zone), computes the first `nextFireAt`, runs the same dry check as a start, and writes
  the document plus the index entry in one commit. `edit` merges the given fields, validates again,
  bumps `generation`, and recomputes `nextFireAt` from `now`; `pause` sets `enabled: false` /
  `nextFireAt: null`; `resume` computes `nextFireAt` from `now` (a pause is never caught up);
  `remove` retires the document and drops the id in one commit while live runs continue with their
  `trigger`.
- **One timer.** `#arm()` waits `min(earliest enabled nextFireAt, now + 60 s)` — never longer than
  a minute, so a laptop that slept notices a missed fire; no enabled schedule means no timer. Ticks,
  timer fires, and run-now all run on one serialized promise chain, so two fires never overlap and
  `close()` can await the fire already inside `prepare`.
- **A tick** reads only its in-memory `{enabled, nextFireAt}` cache and writes nothing when nothing
  is due. For a due schedule it takes the **latest** due fire time, counts the earlier ones
  (`dueFireTimes`, capped at `"10000+"`), and fires with reason `cron` when it is at most 120 s
  late, else `catch_up`. `catchUp: "all"` (default) always fires that latest time; `<ms>` fires it
  only inside the window; `0` only inside the 120 s tolerance. Skipped earlier times become one
  `missed` fire-log entry (`count`, `from`, `to`) and never start a run.
- **One fire commit.** The runner loads the playbook at fire time (`resolveRunRequest`), prepares
  outside any commit (model check, script pins, worktree), then in a single commit re-reads the
  document and re-checks the index, `uid`, `generation`, `enabled`, `lastFire.fireAt < fireAt`, the
  run index and the overlap rule; it then creates the run task, writes the run mirror/history/index
  entry (`run_started` detail `<playbookId> (schedule <id>)`) and the new schedule state
  (`lastFire`, `nextFireAt`, `liveRunId`, `runIds`, `fires`, `consecutiveFailures = 0`). The run id
  is deterministic — `scheduleRunId(uid, fireAt)` is a ULID whose time part is the fire time and
  whose random part is `sha256(uid:fireAt)` — so a crash before the commit re-fires the same instant
  with the same id (and reuses `<home>/worktrees/<runId>`), and a commit that already landed is
  adopted as this fire's outcome instead of starting a second run. Only after the commit does the
  host `resume()`.
- **A refusal** (the playbook load, input coercion, a script pin, the worktree, the model check) is
  a document-only commit: `lastFire`/fire-log `status: "refused"`, the `ArgosError.code`, its
  message cut to 500 characters (a non-`ArgosError` contributes only `error.name`),
  `consecutiveFailures + 1`, and the next `nextFireAt`. Nothing is retried before the next fire
  time and a schedule is never paused or deleted by itself. A failure *after* the run exists is a
  run failure, visible through `liveRunId`/the run status.
- **Overlap.** `skip` (default) checks `liveRunId` against one run document: a removed run, a
  terminal run, and a terminal parent with a running after-task are all "not live". A skipped fire
  writes `skipped_overlap` and advances `nextFireAt`; `allow` starts anyway and `liveRunId` names
  the newest run. Run now (`runSchedule`) uses a fresh ULID, `fireAt = now`, reason `run_now`,
  works on a paused schedule, never touches `nextFireAt`, waits behind an active fire, and refuses
  with `run_active` (naming the live run) when `skip` holds a live run and the request is refused
  before any write.
- **Retention.** After a fire that started a run, outside the fire's commit and unable to fail it,
  `#prune` removes runs beyond the newest `keep` through `ArgosHost.removeRun`. A run that is still
  live (or has a running after-task) and a run whose worktree directory still exists are skipped and
  retried after the next fire; retention never removes a worktree or a branch.

**Run provenance (FR8.3).** A scheduled run's record (and `RunSummary`) carries
`trigger: { kind: "schedule", scheduleId, fireAt, reason: "cron"|"catch_up"|"run_now" }`; a manual
run omits the key entirely, so old records and goldens are unchanged. An after-task child does
**not** copy its parent's `trigger`; a retry clone keeps it (same `runId`). `argos ls --schedule
<id>` filters on `trigger.scheduleId`, and the human `argos ls` line appends `[schedule <id>]`.

**Executor pin (executor spec FR10–FR12).** `ScheduleDoc.executor?` is canonical and
strict-hydrated (a hand-edited value is refused, never fired), set by `argos schedule add|edit
--executor` / `POST /schedules {executor}`, and copied into every run the fire starts. `add` and
`edit` run the same dry check, so an executor the server cannot run is refused at add time; a fire
whose resolved executor is unregistered commits a `refused` entry with `executor_unavailable` and
starts no run. A schedule without `executor` re-resolves the playbook then the server default at
every fire, so pin it to keep a nightly run on one substrate. `ScheduleSummary.executor` publishes
that stored pin whenever the document holds one — `paseo` included — because it is the operator's
**pin**, never the effective substrate: a read route does not resolve a playbook, so an unpinned
schedule omits the key instead of guessing. `RunSummary.executor` keeps its own rule (omit absent
and `paseo`), which is what keeps every run golden byte-identical.

## Paseo adapter

`packages/core/src/paseo/` is exposed on `@thaodangspace/argos-core/paseo`, never from the package root.
`client.ts` is the **only** file allowed to import `@getpaseo/*`; every test uses
`test/fakes/paseo.ts` or the deterministic fake, so no test opens a socket.

```ts
interface PaseoPort {
  readonly supportsLabelFilter: boolean;
  listByLabels(labels): Promise<AgentRef[]>;
  create(input): Promise<AgentRef>;
  refresh(agentId): Promise<AgentInfo | null>;
  waitForFinish(agentId, timeoutMs): Promise<FinishResult>;
  archive(agentId): Promise<void>;
  providersSnapshot(): Promise<ProviderCatalog>;
}
```

| Port error | Argos code / behavior |
|---|---|
| `PaseoUnreachableError` | `paseo_unreachable` (launch and poll both park to the deadline; a launch retry adopts by request id) |
| `LabelFilterUnsupportedError` | `launch_uncertain` in the crash window |
| `QuotaError` | next fallback target; all blocked → `provider_exhausted` |
| `AgentMissingError` | one handover relaunch, then `agent_missing` |
| `ProviderTimeoutError` | keeps polling; the durable deadline owns retries |

Classification is centralized in `port.ts` (`isQuotaError`, `isLabelFilterUnsupported`,
`isConnectionError`, `isAgentMissing`, `classifyPaseoFailure`), matching message/code/HTTP status
because the daemon exposes no typed quota enum. `client.ts` maps connect/auth failures to
`paseo_unreachable`, redacts `ARGOS_PASEO_PASSWORD`, connects lazily, reuses the client, and
disables the SDK's reconnect loop (Argos paces retries).

**Targets/quota (FR24).** `model-catalog.ts` loads `providers.snapshot()`. `resolveStepTargets`
returns the resolved step agent then role fallbacks, deduped. `missingTargets` checks main and
after-task steps, renders whole-value `{{ inputs.x }}`, accepts aliases, and returns every unknown
target; `startRun` refuses `model_unavailable` before any task. Quota is a target hop, not a retry:
`agent-step.ts` keeps a ledger merged with the run record's `exhausted`, and `argos.run` merges it
into `RunRecord.exhausted` before mirroring. All blocked → `provider_exhausted`. The primary
target's `modeId`/`thinking` apply; fallbacks carry provider/model only.

A quota hit can also arrive **after** launch: an error status/refresh failure, or a turn that ends
on a bare usage-limit notice ("You've hit your 5-hour limit · resets …") instead of the schema
result. `isQuotaNotice` (short text, only checked once the result failed the schema) classifies
it; `status()` archives the agent, records the target, and relaunches the same attempt on the
next available target (`argos/handover=1` label + handover note). Nothing left →
`provider_exhausted` with the ledger.

**Quota policy.** `providers` (playbook `defaults.providers`, else `defaults/main.yaml`
`providers`, whole object) resolves to `PlaybookIR.providers` = `{ onExhausted, exhaustedForMs?,
maxWaitMs? }`; absent keeps the IR (and hash) unchanged. `exhausted_for` overrides the executor's
15 min window per step (`StepAgentContext.quotaWindowMs`). With `on_exhausted: wait`,
`argos.step` turns `provider_exhausted` into a sleep until the first candidate leaves its window
(min 30 s), then a fresh local attempt (a `<dispatchAttempt>.<k>` request id; the archived quota
agent is never adopted; preferred target first). These relaunches are counted in `quotaRelaunches` and do not
consume `retries`; `max_wait` bounds the total wait from the first exhaustion
(`quotaWaitSince`), after which the step fails `provider_exhausted`. Default `fail`. The upstream
`providers.fallback` key is parsed and ignored.

**Session archive.** `archive` (playbook `defaults.archive`, else `defaults/main.yaml` `archive`,
whole object) resolves to `PlaybookIR.archive` = `{ agents: "on_success", keepOutcomes }`;
`agents: never` or no block keeps the IR (and hash) unchanged. The run task copies it onto each
agent step as `StepTaskInput.archiveAgent`, and `collect` calls the optional
`StepExecutor.archive` just **before** the terminal commit when the result has no `errorCode` and
its outcome is not in `keepOutcomes` (`collect` never needs the session, so a crash in between only
archives again). Best effort: a throw is swallowed unless the invocation was aborted. The Paseo
port's `archive` also archives the agent's workspace — Paseo gives each Argos agent its own
workspace, and an archived agent alone leaves its sidebar row behind as "done" — but only when a
project scan (`agents.list` by `projectKeys`, at most 10 pages of 200) finds no other live agent in
it and the checkout is not a Paseo-owned worktree; otherwise, or on any read failure, it archives
the agent alone. The handover and quota relaunch archives go through the same port call. hc has no
`archive` (its terminals are left as they are).

**Structured output (D12).** `output.ts` compiles `outputs` + `outcomes` to
`{ type:"object", properties:{...}, required:[...], additionalProperties:false }`.
`parseStepResult` prefers a structured `output`; invalid output is not re-parsed as prose. Plain
text is parsed only when outputs are declared, and only from one fenced ```json block or a bare
JSON object; two fences is ambiguous → `invalid_output`. `invalid_output` retries like a timeout.
`PROVIDER_OUTPUT_CAPABILITIES` records the manual probe; unknown providers default to structured.

**Launch/crash/handover.** `launch` adopts the first non-archived agent matching
`{ "argos/launch": requestId }`, else creates with provider, `cwd`, rendered prompt (including
`{{ feedback }}`), labels `argos/launch|run|step|attempt`, and `outputSchema`; `idempotencyKey` is
the request id. `launchAttempted` is committed before the executor call; if labels cannot be
filtered and a re-entry sees it, `launch` fails `launch_uncertain` instead of blind-relaunching.
An archived/missing agent triggers one handover (archive + replacement with `argos/handover=1`
and a prompt note); a second occurrence is `agent_missing`.

The SDK's `waitForFinish()` exposes text but no structured JSON value, so the port leaves
`FinishResult.output` undefined and relies on the fenced-JSON fallback.

**Deterministic fake.** `fake.ts` is used only by `ARGOS_FAKE_PASEO=1`. In-memory by default;
file-backed when a `statePath` is passed (`argos serve` passes `$ARGOS_HOME`). `fake-paseo.json`
is the snapshot, `fake-paseo-launches.jsonl` the append-only creation ledger (the E2E counts
creations there). The fake reads the test-only block/release and outage env knobs documented above;
a `continue` never creates an agent, it increments the same one, and the snapshot keeps a bounded
(100) `sends` ledger of ids and numbers only — the constant prompt text is never stored.

## herdr-core (`hc`) adapter

`packages/core/src/hc/` is exposed on `@thaodangspace/argos-core/hc`, never from the package root.
herdr-core is a **terminal host**: JSON-RPC 2.0 over its Unix socket (a named pipe on Windows),
plain mode (one JSON object per line, params by name), protocol generation 1. `port.ts` is the
whole seam and holds the one `kind` → code table; `client.ts` is the only `node:net` user and
resolves the socket through hc's chain (`HC_SOCKET`, config `socket`, `$XDG_RUNTIME_DIR`,
`/run/user/<uid>`, session state dir; `HC_SESSION` defaults to `default`), connects lazily, and
never spawns an `hc` process.

```ts
interface HcPort {
  hello(): Promise<HcHello>;                       // {generation, version, core, methods, features}
  serverStatus(): Promise<HcServerStatus>;          // pid, version, live/finished counts
  templatesList(): Promise<HcTemplate[]>;           // the hc/<template> catalog
  runTerminal(input): Promise<HcRunResult>;         // argv, cwd, name, labels; never `rm`
  getTerminal(terminal): Promise<HcTerminal>;       // one call per step poll
  listTerminals(options?): Promise<HcTerminal[]>;   // {all, labels} adoption filter
  sendText(input): Promise<HcSendResult>;           // {if: "idle"} prompt delivery
  readTerminal(terminal, options?): Promise<HcReadResult>;
  killTerminal(terminal): Promise<HcKillResult>;    // settle cleanup before rm
  removeTerminal(terminal): Promise<HcRemoveResult>; // hc refuses a live terminal (`kind: "live"`)
}
```

| Port error | Argos code / behavior |
|---|---|
| `HcTransportError` (connect/read/write/timeout/closed) | `executor_unreachable` (launch and poll both park to the deadline; a launch retry adopts the terminal a failed call created) |
| kind `unreachable` | `executor_unreachable` |
| kinds `hc_missing`, `incompatible`, `unsupported_generation`, `needs_update`, `unavailable`, `unknown` | `executor_unavailable` (the registry refuses to advertise the core) |
| kinds `not_found`, `machine_unknown` | the handover path: one relaunch, then `agent_missing` |
| kind `name_taken` | adopt the terminal by name; an unreadable adoption is `launch_uncertain` |
| other kinds (`blocked`, `status_mismatch`, `finished`, `live`, `invalid_params`, `spawn_failed`, `conflict`) | `step_failed` |

**Targets (FR18).** A playbook targets hc the Paseo way — `agent: { provider: hc, model: <template> }`
— and the canonical target is `hc/<template>`; `herdr`/`herdr-core` are accepted spellings.
`HcCatalog` is built from `templates.list` (a template whose entry carries an `error` is not
usable), and the host's existing `missingTargets` check turns an absent template into
`model_unavailable` before any task. Usage/cost stays absent (hc reports no counters).

**Launch/adoption (FR19, FR26).** `launch` resolves the step's template, then adopts by
`terminal.list {all: true, labels: {"argos/launch": requestId}}`, then creates:
`argv = [template, renderedPrompt]`, `cwd` = the run's effective cwd, `name` =
`argos-<16 hex of a hash of the request id>` (hc names are 1–32 of `[a-z0-9-_]`), labels
`argos/launch|run|step|attempt|home` (plus `argos/handover=1` on a relaunch). A `name_taken` reply
is an adoption, not a retry. `rm` is never passed at launch, so the crash window can adopt; a
re-entered `launch` therefore never creates a second terminal.

**Prompt delivery (FR20).** `terminal.run` reports `first_message.sent`. While hc says "not sent"
and `turn === 0`, `status()` types the prompt with `terminal.send {if: "idle"}`; once delivered,
hc's own record says so, which makes this exactly-once with no checkpoint state. `status_mismatch`,
`blocked`, and `finished` replies mean "not now" and are retried on the next poll.

**Status/collect (FR21–FR23).** `status()` is one `terminal.get` per existing poll tick (`pollMs`),
never an event subscription. `working`/`idle`/an unknown word keeps the step running; `blocked` is
`running` with a `blocked: <msg>` detail (a human can answer in the terminal, and the step deadline
still governs — v1 does not turn it into an Argos gate). A `done` status word or a finished terminal
decides the attempt: a step that declares `outputs` reads the terminal text once (`terminal.read`,
ANSI/OSC stripped) and parses it with the shared fenced-JSON fallback (`invalid_output` retries as
today); a step with no declared outputs settles on the exit code (`0` → `success` or the first
declared outcome, non-zero/signal/killed → `step_failed`). `collect` removes the terminal exactly
once, killing it first when hc still reports it live, and never fails a step over cleanup.

**Handover (FR24).** A lost terminal (`not_found`/`machine_unknown`) gets one relaunch with a new
name, `argos/handover=1`, and a handover note; a second loss is `agent_missing`.

**Templates are machine-level assets; Argos ships packs, not programs.** hc reads one templates
directory per machine (`--dir` → `$XDG_CONFIG_HOME/herdr-core/templates` → `~/.config/herdr-core/
templates`), so `argos hc templates install` writes the `.md` files there and the program into
`$ARGOS_HOME/hc/packs/<pack>@<version>/`, and records the claim in `$ARGOS_HOME/hc/packs.json`
(Argos-owned: hc never reads it). Nothing in `src/hc/` changed for this — the adapter still only
knows `templates.list`, and a pack is an operator-installable asset outside the engine. See
[`docs/hc-templates.md`](docs/hc-templates.md).

**Deterministic fake (Phase 7).** `fake.ts` is used only by `ARGOS_FAKE_EXECUTOR=hc`. In-memory by
default; file-backed when a `statePath` is passed (`argos serve` passes `ARGOS_FAKE_HC_DIR`, else
`$ARGOS_HOME`). `fake-hc.json` is the atomically rewritten snapshot (terminal state included, so a
finished terminal is not re-run), `fake-hc-launches.jsonl` the append-only `terminal.run` ledger
(the E2E counts creations there). Every terminal is `working` on creation and `finished` with exit
code `0` on the next poll; `ARGOS_FAKE_HC_BLOCK_STEP` holds one step's terminal `working` until
`ARGOS_FAKE_HC_RELEASE_FILE` exists. `ARGOS_FAKE_PASEO=1` — and every other fake selection, such as
`ARGOS_FAKE_EXECUTOR=rex` — leaves hc unregistered, because a real core is probed only when
`ARGOS_FAKE_EXECUTOR` is unset/empty and `ARGOS_FAKE_PASEO` is not `1` (`shouldProbeHc`, the same
rule `shouldProbeRex` applies); a test-only server therefore never depends on whatever core runs on
the machine. `test/fakes/hc.ts` is the
separate, call-by-call port the adapter unit suites drive.

## Rex (`rex`) adapter

`packages/core/src/rex/` is exposed on `@thaodangspace/argos-core/rex`, never from the package root.
Rex is a **terminal host** reached over one HTTP WebSocket (`GET /api/control`, subprotocol
`rex.control.v1`, plain JSON: `{"type":"hello","api_revision":N}` → `welcome`,
then `{type:"request",id,method,payload}` → `{type:"response",id,seq,payload|error}`). `port.ts` is
the whole seam and holds the one `code` → code table; `client.ts` is the only `node:http`/
`node:https` user (and the only file that resolves the endpoint), upgrades by hand (masked text
frames, ping/pong, a `limits.max_message_bytes` cap), connects lazily, and never spawns a `rex`
process. Nothing under `src/rex` imports `node:net`.

```ts
interface RexPort {
  hello(): Promise<RexHello>;                       // welcome: api_revision, api_server_revision, limits
  serverVersion(): Promise<RexServerVersion>;       // server.version
  serverStatus(): Promise<RexServerStatus>;         // server.status: pid, instance, session count
  listSessions(): Promise<RexSession[]>;            // session.list (the adoption scan's first step)
  createSession(input?): Promise<RexSessionCreated>; // session.create — only when none is labelled argos
  attach(sessionId): Promise<RexSessionAttach>;     // session.attach, required before list_blocks
  listBlocks(sessionId): Promise<RexBlock[]>;       // session.list_blocks, detached included
  newBlock(input): Promise<RexNewBlockResult>;      // session.new_block: one detached terminal
  blockMethod(input): Promise<unknown>;             // the escape hatch: a block method by name
  programStatus(sessionId, blockId): Promise<RexProgramStatus>; // …terminal.program_status
  process(sessionId, blockId): Promise<RexProcess>; // …terminal.process: last_exit, foreground
  format(sessionId, blockId, input?): Promise<RexFormat>;       // …terminal.format: the screen
  write(sessionId, blockId, data): Promise<RexWriteResult>;     // …terminal.write
  closeBlock(sessionId, blockId): Promise<RexCloseBlockResult>; // block.close
  destroySession(sessionId): Promise<void>;         // session.destroy — only a session Argos created
}
```

| Port error | Argos code / behavior |
|---|---|
| `RexTransportError` (connect/read/write/close/timeout) | `executor_unreachable` (launch and poll both park to the deadline; a launch retry adopts the block a failed call created) |
| `RexUnavailableError` (no welcome, another protocol, `api_revision` outside 1–24) | `executor_unavailable` (the registry refuses to advertise the server) |
| codes `bad_request`, `invalid_params` | `invalid_request` (a bad call is a bug, not a step failure) |
| codes `session_not_found`, `not_found`, `method_not_found` | the handover family: one relaunch, then `agent_missing` (`session_not_found` alone is the session-reuse path) |
| `conflict`, `not_supported`, `refused`, `client_unavailable`, `too_large`, `revision_too_low`, `timeout`, `internal`, any unknown code | `step_failed` |

**Endpoint (FR4).** `ARGOS_REX_SERVER`, then `REX_SERVER` (what Rex sets in its own terminals), then
the platform default (`$XDG_RUNTIME_DIR/rex/server.sock`, the macOS application-support path, the
Windows named pipe), accepting `unix://`, `npipe://`, `tcp://`, `http://`, `https://`. A malformed
value is `executor_unreachable`, never reinterpreted, and nothing reads Rex' config or state files.

**Targets (FR9–FR12).** Rex has no template roster, so a `rex` target is an operator-owned **agent
definition**: `$ARGOS_HOME/rex/agents/<name>.json` = `{argv: string[], cwd?, input:
"terminal"|"file", promptArg?}` (strict; `cwd` absolute; `promptArg` required for `file`), name from
the file name, canonical target `rex/<name>`, `rex-server`/`superlogical` accepted spellings.
`RexCatalog.load(home)` reads it once at serve start (never throws: a malformed file is one reported
entry), and the host's existing `missingTargets` check turns an absent agent into
`model_unavailable` before any task. The name is the file's base name, matched against
`^[a-z0-9][a-z0-9_-]{0,31}$` (so it can never be a path), never a field inside the file.
`ExecutorInfo.templates` publishes the roster as `rex/<name>`.

**`argos rex agents` is offline** (`node:fs` only, no server, socket, or SQLite): `add|ls|rm` write
and read that directory, refuse an existing definition without `--force`, check that `argv[0]`
resolves to an executable regular file, and write atomically at `0600`. A flag value that starts
with `--` needs the `=` form (`--prompt-arg=--prompt-file`), because the parser would otherwise read
it as a second flag. `argos serve` reads the directory once at startup, so an edit needs a restart.

**Prompt delivery (FR11).** Two modes, chosen per agent, behind one `deliverPrompt()`: `terminal`
puts the rendered prompt in `options.initial_input` **byte-identical** at creation, and a `file`
agent gets `<home>/rex/prompts/<runId>.<stepId>.<attempt>.txt` (`0600` in a `0700` directory,
atomic write) with `promptArg` and the path appended to the argv. Neither puts the prompt in a log,
the database, or the run record; only the **path** can appear in an attempt `detail`. `collect`
removes the file, and every launch sweeps `*.txt` files older than 24 h (a cancelled run never
reaches `collect`, so the sweep is what eventually removes its file). An interrupted write leaves a
`<name>.txt.argos-tmp-<pid>-<n>` sibling behind instead of the `.txt` file, so the sweep matches that
shape too — it holds a prompt either way.

**Launch/adoption (FR13–FR15).** Launch adopts by label first — `session.list` → `session.attach` →
`session.list_blocks`, matching exactly one `argos-<runId 12>-<stepId 24>-<attempt>-<digest 12 hex>`
(Rex offers **no key/value labels**, so the whole identity is that one string) — then creates one
**detached** block (`session.new_block`, flavor `com.superlogical.terminal.shell`, never a window):
`options = {shell: "", command: argv, cwd, exit: {on_completion: false}, initial_input?}`. `shell`
is the empty string, **never** `"none"` (measured: `"none"` loses the exit code and prints a login
banner into the adopted screen). `idempotency_key` carries the request id as defence in depth only
(measured: it does not deduplicate on preview.25). A scan that cannot run, or two matches, is
`launch_uncertain` naming what it saw — never a blind create.

**Status/collect (FR16–FR19).** `status()` is exactly two calls per existing poll tick:
`…terminal.program_status` + `…terminal.process`. `working`/`idle`/an unknown word keeps the step
running; `blocked` is `running` with a `blocked: <msg>` detail (a human may be answering in the
terminal; the step deadline still governs — never a gate); `done`/`error`, or a `last_exit`, settles.
A step that declares `outputs` reads the screen **once** (`…terminal.format {format:"text",
trim:true}`) and parses it with the shared fenced-JSON fallback (`invalid_output` retries as today);
a step with no declared outputs settles on the exit code. `collect` sends one `block.close`,
best-effort, and never destroys the session — Rex restores sessions and an operator's session must
never be touched. The session strategy is one lazily created, reused session labelled `argos`,
created only when `session.list` has none, shared by every attempt of every run that instance serves,
and re-created (or re-adopted) plus one retried call on `session_not_found`. A lost block
(`not_found`/`method_not_found`) gets exactly one handover relaunch with a new label
(`argos/handover` in the detail), then `agent_missing`. `usage`/COST stays absent: Rex reports no
provider counters and nothing is estimated.

**Deterministic fake (Phase 6).** `fake.ts` is used only by `ARGOS_FAKE_EXECUTOR=rex`. In-memory by
default; file-backed when a `statePath` is passed (`argos serve` passes `ARGOS_FAKE_REX_DIR`, else
`$ARGOS_HOME`). `fake-rex.json` is the atomically rewritten snapshot (sessions, blocks, labels, and
each block's state, so a finished block is not re-run), `fake-rex-launches.jsonl` the append-only
`session.new_block` ledger (the E2E counts creations there). Every block is `working` on creation
and `done` with exit code `0` on the next poll; `ARGOS_FAKE_REX_BLOCK_STEP` holds one step's block
`working` until `ARGOS_FAKE_REX_RELEASE_FILE` exists. It opens no socket and spawns no program.
`ARGOS_FAKE_EXECUTOR` selects exactly one fake, so `ARGOS_FAKE_EXECUTOR=rex` registers `rex` and
leaves `hc` absent (`paseo`, the entry the registry always carries, becomes the default).
`test/fakes/rex.ts` is the separate, call-by-call port the adapter unit suites drive.

## Scripts, worktrees, read-only

A script step is dispatched by the same `dispatchStep` effect and settles through the same
`stepSettled` event as an agent step. `argos.script` is created for a frozen `kind: script` step,
`argos.delay` for a `delay` step and `argos.worktree` for a `worktree` step; only an agent step
reaches the executor.

- Resolution and pinning (FR3): `<script>` must be a bare file name (no `/`, no `..`, not absolute),
  looked up in `.argos/scripts/` then `.paseo/plugins/playbooks/scripts/` of the **run cwd**, then
  `<home>/scripts` when the host has a home, and must be an executable regular file.
  `ArgosHost.startRun` resolves and hashes every main-step and after-step script **before the
  worktree exists** (`src/durable/tasks/script-pin.ts`) and stores `RunRecord.scripts:
  Record<name, { path, sha256 }>`; a missing or non-executable script is `playbook_invalid` naming
  the step with no task and no worktree. Resolution uses the repo root (so local helpers work);
  execution uses `cwd = worktree.path` when isolation is on, otherwise the run cwd. A script that
  an earlier step would create is therefore refused at start (documented compat divergence).
- `run` re-hashes the pinned file **before every spawn** (first run, an exit-75 re-run, a resume, a
  local retry). A changed, moved, or deleted file settles the step as `script_changed` (the detail
  says "missing" for a deleted file) and the engine never retries it; `argos retry` re-pins. A
  record without `scripts` (written before pinning) keeps resolve-at-prepare (FR3.6).
- `run` spawns with `shell: false`, the filtered env, and bounded (8 KiB) stdout/stderr **tails**.
  Exit `75` (`SCRIPT_NOT_YET`) commits `sleeping { until: now + pollMs }` and re-runs with
  `runs + 1`; any other non-zero exit is terminal. A script still alive at the deadline is killed
  and fails `script_timeout`. The child is killed on `runtime.signal` abort and on deadline; on
  POSIX it is `detached` and killed by process group.
- `collect` commits a terminal completed task whose result is a `StepTaskResult`; success reports
  outcome `success` (or the first declared outcome) and exposes `stdout`, `stderr`,
  `exitCode`/`exit_code`, `runs`. Declared output names are never parsed as JSON. The receipt also
  carries `exitCode`, `runs`, `signal`, and a bounded `detail`, and its `stdout`/`stderr` are the
  `SCRIPT_OUTPUT_LIMIT` (8 KiB) **tails** of the final execution (an exit-75 re-run starts a fresh
  tail, so only the last run's end survives), set whether or not the playbook
  declares outputs and omitted when a side is empty (measured: a 200 KiB print leaves exactly
  8 192 characters ending on the last line). The run record keeps them
  per attempt as `AttemptRecord.streams`, beside `detail` (whitespace collapsed, cut to 500) and
  `exitCode`; `ATTEMPT_STREAM_KEEP` = 10 bounds a step's document to its newest 10 attempts, older
  ones keeping `detail`/`exitCode` and dropping `streams`. `detail` is executor-agnostic: a script's
  reason, or hc's exit-code/signal note; a Paseo attempt has none.
- Env filter (FR2, `src/engine/env.ts`): a script is deny-by-default. It inherits only the
  baseline — `PATH`, `HOME`, `LANG`, `LC_*`, `TZ`, `USER`, `LOGNAME`, `SHELL`, `TERM`, `TMPDIR`,
  `TMP`, `TEMP`, `SystemRoot`, `PATHEXT`, `COMSPEC` (matched case-insensitively) — plus the step's
  `env:` grants: an exact name (grants it even when it looks like a credential), `PREFIX_*` (a
  literal prefix ending in `_`; never a name matching
  `/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i`), or `"*"` (every non-secret name — the old behavior;
  `argos validate` warns `env_inherit_all`). Anything else is `playbook_invalid` naming the step.
  `SCRIPT_ENV_DENY` — `ARGOS_PASEO_PASSWORD`, `ARGOS_HOME`, `ARGOS_PORT`, `ARGOS_EXECUTOR`,
  `ARGOS_PASEO_URL`, and the `ARGOS_FAKE_PASEO*`/`ARGOS_FAKE_EXECUTOR`/`ARGOS_FAKE_HC_*` test
  knobs — is never passed, even when granted exactly; the loader
  warns `env_denied` and the IR keeps the entry verbatim. A spawned child therefore sees no name
  the playbook did not grant. Output keys are sorted for byte-stable checkpoints/logs. The same
  pattern redacts secrets from git error messages (FR2.6).

A delay step (`delay: 30m`, kind inferred, or `kind: delay`) gets an `argos.delay` child through
the same `dispatchStep`/`stepSettled` path. `run-plan.ts` resolves the duration against the run
inputs at dispatch (`resolveTimeoutValue`: ms, `"30m"`, or a whole-value `{{ inputs.x }}`); `arm`
commits the absolute `until`, and `wait` settles the outcome (`success`, or the first declared
one) once `now >= until`. Each park is `sleeping` for at most `DELAY_SLICE_MS` (60 s) because a
Node timer does not advance while macOS sleeps; every wake re-reads the wall clock. Nothing
recomputes `until`, so a host restart resumes the same instant, and a host that comes back late
settles on its first turn. `timedOutAttempts` skips delay steps (no step timeout); the loader refuses `timeout`,
`retries`, `prompt`, `role`, `agent`, `script`, `gate`, `choices`, `env`, `inputs`, `outputs`,
`poll*`, and `use` on them, a non-positive literal, and a template naming an undeclared input. An
unresolvable template at dispatch settles `step_failed`. A step without `delay` adds no IR key,
so existing playbook hashes are unchanged.

`retryStep` re-pins (FR3.4): when the record has `scripts`, every script step in the reset
`downstreamClosure` is resolved and hashed again — a missing one refuses the retry
(`playbook_invalid`) before any task exists — and each changed digest appends a `script_repinned`
history event whose `detail` is `<name>: <old sha256> -> <new sha256>`. An after-task child copies
the parent's pins (`planAfterRun`), and a record written before pinning (no `scripts`) keeps the
resolve-at-prepare path (FR3.6).

**Deferred worktree step.** A top-level step `worktree: { base?: <ref> }` (or `kind: worktree`
for the default base) creates the run's checkout **when that step is reached**, so a playbook can
select work first and end through a `branch` before touching git. `argos.worktree` runs
`createRunWorktree` against `RunRecord.cwd`; the run task installs the receipt's `{path, branch,
baseSha}` on the record in the same commit that dispatches its dependents (`StepSettlement.worktree`,
`WorktreeRecordSchema`), and every later agent/script child uses `record.worktree.path` as `cwd`,
so a restart cannot dispatch a dependent in the source checkout. It is a barrier: the loader allows
exactly one, refuses it inside a sub-playbook or an after-task, refuses `isolation: worktree`
beside it (and the `--isolation` override is `invalid_request` at start), and refuses any step that
is neither upstream nor downstream of it through `needs`, so nothing is dispatched in parallel with
the creation. Re-entry adopts the run's existing worktree (the same run id and branch reconcile a
restart); a malformed success receipt settles `worktree_failed` rather than falling back to the
source checkout. The source checkout's dirtiness is checked only when the step runs
(`worktree_base_dirty`), and cleanup stays manual (`argos worktree rm`/`gc`).

**Worktree isolation (D9).** `createRunWorktree({ repo, home, runId, base?, git? })` →
`{ path, branch, baseSha }`: `<ARGOS_HOME>/worktrees/<runId>`, branch `argos/<runId>`, created
from `origin/<base>` after `git fetch --prune origin`. Base order: `isolation.base` →
`refs/remotes/origin/HEAD` → the current branch when `origin/<branch>` exists → `origin/main` →
`origin/master`. A dirty source checkout is `worktree_base_dirty` before `git worktree add`; an
unresolvable base or other git failure is `worktree_failed` with redacted stderr. Idempotent per
run id: a clean existing worktree is returned, a branch without checkout is re-attached, a dirty
one is refused. `startRun` creates it when the effective isolation is `{mode:"worktree"}` (from the
IR or the `--isolation` override), stores it in `RunRecord.worktree`, and gives every agent/script
child the worktree as `cwd`. Refusals happen before the run task exists, so no agent launches.
Worktrees are never removed automatically: `argos worktree rm` and `argos worktree gc` (FR4,
`durable/worktrees.ts`) are the only paths, they take the path and branch from the record only
(guarded against `runWorktreePath`/`runWorktreeBranch`), refuse a live run with `run_active`, and
keep `argos/<runId>` unless `--delete-branch` is passed. `reattachRunWorktree` puts the branch back,
so `argos retry` works after a removal (a deleted branch refuses the retry with `worktree_failed`).
`listRunWorktrees` lists them. `src/git/exec.ts` is the only git spawner: `execFile("git", [args])`,
never a shell/library; `GitRunner` is injectable.

**Read-only guard (D8).** `role.readonly` becomes `readonly: true` on the step/script input.
Before launch (or the script's first execution) `takeSnapshot(cwd)` records `git rev-parse HEAD`
plus `git status --porcelain=v1 -z`; `collect` takes a second snapshot and compares. Any
difference fails the step with `readonly_violation` and drops its outputs; changed paths are
committed as `readonlyViolation` before the terminal outcome, and the worktree is left as the step
left it. A read-only step in a non-git directory fails `step_failed` instead of pretending; a step
whose role is not read-only is not snapshotted. **The guard detects, it does not prevent**:
created-and-deleted files, new files inside an already-untracked directory (the `?? dir/` entry
does not change), and ignored paths are invisible.

## RPC + CLI

`packages/core/src/rpc/` has two subpaths: `@thaodangspace/argos-core/rpc` (`contracts.ts` + `client.ts`; no
durable imports, safe for the CLI and the web UI) and `@thaodangspace/argos-core/rpc/server` (`server.ts`; imports the
durable host and is imported only by `argos serve`). `rpc/summary.ts` projects mirrored documents
to the public read model. The CLI source never imports `@thaodangspace/argos-core/durable`, `@thaodangspace/argos-core/git`,
`@thaodangspace/argos-core/hc`, `node:sqlite`, `node:net`, or `@earendil-works/*`; only
`commands/serve.ts` may import `@thaodangspace/argos-core/rpc/server` or the `hc` subpath
(`packages/cli/test/import-graph.test.ts`).

Contract highlights: `StartRunRequest`, `DecideGateRequest`, `RunSummary`, `RunDetail`,
`ServerInfo`, `DoctorReport`, and the schedule shapes (`ScheduleCreateRequest`,
`ScheduleEditRequest`, `ScheduleSummary`, `ScheduleDetail`, `ScheduleFire`). `RunSummary`/
`RunDetail` never contain `ir`, prompts, agent messages, transcripts, or credential-like inputs;
`RunDetail.gates` comes from the gate documents (fresher than the mirror after a decision).
`GateSummary.createdAt?` is the additive field the web inbox orders by: `toGateSummary` projects
the gate record's open time, a record that predates the field omits the key rather than writing
`null`, an older server still parses, and `ARGOS_RPC_VERSION` (1) moves only for a breaking change.
The executor surfaces are additive: `StartRunRequest.executor?` (normalized server-side; unknown
`invalid_request`, unregistered `executor_unavailable`), `RunSummary.executor?` (present only when
not `paseo`), `ServerInfo.executors?: ExecutorInfo[]`, and `ScheduleSummary.executor?`.
`ExecutorInfo.templates?` is the live roster of an executor whose catalog **is** a template roster
(`hc`, one canonical `hc/<template>` per entry, sorted, capped at `EXECUTOR_TEMPLATE_LIMIT` = 100
where the list is built; `paseo` omits it). It is optional and additive, so absent means "cannot
tell", never "empty": an older server still parses, and `argos doctor`/`argos hc templates verify`
say so instead of inventing news. The
list projection stays lean; `RunDetail.steps` use `StepDetailSummary` instead of `StepSummary` and
add each step's `attempts` (`n`, timing, `target`, `usage`, `outcome`, `errorCode`, plus the additive
`detail`, `exitCode`, `streams`, and `continues` of a settled attempt — a stream is the last
`STEP_OUTPUT_VALUE_LIMIT` characters behind a `… (truncated)` line, so it keeps its tail while
`boundedOutput` still keeps an agent output's head), its `outcome`, and its declared `outputs`
(credential-shaped names dropped, values cut at `STEP_OUTPUT_VALUE_LIMIT` = 4,000; a script step
whose attempts carry `streams` drops `stdout`/`stderr` here, because they are published per attempt
instead — the record keeps them, so `when` conditions and the frozen document do not change) — that
is what the UI renders as a step log. Those three attempt fields are optional and additive, so
`ARGOS_RPC_VERSION` stays `1`. Each
`StepSummary.usage` aggregates that step's attempts and `RunSummary.usage` is the workflow total
over every main step (counters summed, `contextWindow*` gauges peaked, absent when nothing was
reported); `argos ls` adds a COST column and `argos status` a `usage` line when there is one, and
the UI shows the run total in its header and each agent step's cost on its row. All
bodies are strict zod schemas; `RPC_ERROR_STATUS` is the single code → HTTP map; bodies are capped
at 1 MiB. `ScheduleSummary` is the document without `uid`, `runIds`, and `fires` (inputs filtered
by `publicInputs`); `ScheduleDetail` adds `fires` and the 10 newest `recentRunIds`.

| Route | Behavior |
|---|---|
| `POST /runs` | validate `cwd` (absolute, NUL-free, existing directory — a git repo is not required; `invalid_request` before any task), then load + validate from `cwd`, then `host.startRun`; `playbook_invalid` before any task; `executor?` selects the substrate |
| `GET /runs` | `{ runs }` newest first, from the `argos.runs` index |
| `GET /runs/:id` | `RunDetail` = summary + bounded history + gate documents |
| `DELETE /runs/:id` | `host.removeRun`: one commit retires the run, history, gate, and idempotency documents and drops the id from `argos.runs`; refuses a live run or a running after-task (`run_terminal`); task records and the worktree are kept |
| `POST /runs/:id/worktree/remove` | `host.removeWorktree` (`argos worktree rm`): path and branch come from the record only (`runWorktreePath`/`runWorktreeBranch`, else `worktree_failed`); a dirty checkout without `force` is `worktree_failed` naming `--force`; `run_active` for a live run; `removed: false` when the run never had a worktree; `deleteBranch` runs `git branch -d` (`-D` with `force`) |
| `POST /worktrees/gc` | `host.gcWorktrees` (`argos worktree gc`): terminal runs whose `updatedAt < now - olderThan` (`<n>(s\|m\|h\|d)`), `dryRun`, per-run `skipped` reasons (`active`, `path_mismatch`, a stable code), and `orphans` under `<home>/worktrees` that no run claims (reported, never deleted) |
| `GET /db/stats` | `host.dbStats` (`argos db stats`): file/WAL size, page counters, row counts by document kind and task kind, live runs by status, idempotency receipts (total/expired). Read-only; needs file-backed storage (`invalid_request` otherwise) |
| `POST /db/purge` | `host.purgeDb` (`argos db purge`): `removeRun` for every **terminal** run older than `olderThan`, retire expired idempotency receipts, delete the terminal task rows (and `record_ids` claims) of the runs it removed; `dryRun` reports only; `vacuum` compacts afterwards; worktrees are never removed |
| `POST /db/vacuum` | `host.vacuumDb` (`argos db vacuum`): `VACUUM` then `PRAGMA wal_checkpoint(TRUNCATE)` (that order — the rewrite goes through the WAL) |
| `POST /runs/:id/cancel` | engine `cancel`; `run_terminal` if finished |
| `POST /runs/:id/retry` | clone a terminal run into a fresh task (same `runId`), reset the step + downstream; refuses non-terminal (`run_terminal`), unknown run/step |
| `POST /runs/:id/fork` | **new** run from one step with the definition reloaded from the run's `cwd`: inherits the settled prefix, records `forkedFrom`, drops gates/loops/trigger/deadline, re-pins the closure's scripts; `definition_conflict` when the edit escapes the reset closure |
| `POST /runs/:id/gates/:gateId` | first writer wins; `gate_unknown`/`gate_already_decided`/`run_terminal` |
| `GET /schedules` | `{schedules: ScheduleSummary[]}` sorted by id, from the `argos.schedules` index (never a run scan) |
| `POST /schedules` | 201 `ScheduleDetail`: `host.addSchedule` (id defaults to the playbook id, `tz` to the server's zone) runs the same dry start check as `POST /runs`; `schedule_exists`, `invalid_request` at 100 schedules |
| `GET /schedules/:id` | `ScheduleDetail` = summary + `fires` + the 10 newest `recentRunIds`; `schedule_unknown` |
| `POST /schedules/:id` | edit (`ScheduleDetail`): merge the given fields, revalidate, `generation + 1`, `nextFireAt` from now; an empty body is `invalid_request` |
| `POST /schedules/:id/pause`, `/resume` | `ScheduleSummary`; pause nulls `nextFireAt`, resume computes it from now (a pause is never caught up) |
| `POST /schedules/:id/run` | 201 `{runId, taskId}`: run now — fresh ULID, `reason: "run_now"`, serialized behind any fire, never changes `nextFireAt`, works on a paused schedule, `run_active` under `overlap: skip` while the live run is running |
| `DELETE /schedules/:id` | `{id, removed: true}`; the runs it started continue and keep their `trigger` |
| `GET /events` | SSE: one `snapshot` then `run` per changed mirror; `: ping` heartbeat; commit-driven |
| `GET /info`, `GET /health` | doctor data / liveness; `/info` includes `executors[]` (`{id, default, reachable, version?, capabilities, templates?}`) |
| `GET /playbooks?cwd=` | discovery for the UI's start form: `{cwd, playbooks:[{id,file,hash,inputs,executor?,isolation?,stepCount}], errors}`; a broken playbook is a per-file `errors[]` entry; `cwd` is validated like `POST /runs` |
| `GET /ui`, `/ui/*` | the embedded SPA (static build, `paths.base = "/ui"`): shell + assets, extension-less deep links fall back to `index.html`, a missing asset is 404, `_app/immutable/*` is immutable-cached. HTML responses set the per-process `HttpOnly; SameSite=Strict` session cookie (spec FR3); API auth accepts that cookie or the bearer token, and a cookie-authenticated write also requires `Origin` = `Host`. `GET /` redirects to `/ui/` only when the UI is present. `/ui/gates` is one of those client routes with no API route behind it: the inbox reads the shared run list, whose summaries already carry each run's gates |

`POST /runs` and every schedule fire share `resolveRunRequest` (`durable/run-request.ts`): `cwd`
validation, then `loadPlaybook`, then input coercion/defaults. `POST /runs` defaults `cwd` to the
server's cwd; the CLI always sends the caller's cwd. Declared inputs are coerced
(`number`/`boolean`/`enum`), defaults fill missing values, a missing required input is
`invalid_request`. `validateRunCwd` runs before `loadPlaybook`: the effective `cwd` must be
absolute, NUL-free, exist, and be a directory (a git repository is not required); otherwise the
route answers 400 `invalid_request` and creates no run, task, or worktree. A fire validates the
stored `cwd` again, every time. `/schedules/...` is claimed by `handleSchedules` before the
`/runs` 404 guard, so an unknown schedule path is the protocol-only 404 (`not_found`) and never
falls through to the run routes. The security model — what the token grants, the env rules, script
pinning, record-only worktree paths, and unattended schedules — is documented in
[`docs/architecture.md`](docs/architecture.md#security).

**Auth/idempotency.** `ensureToken()` writes 32 random bytes as hex to `$ARGOS_HOME/token`
(`0600`) on first serve; every request needs `Authorization: Bearer <token>` (SHA-256 +
`timingSafeEqual`). The token is never logged. `OPTIONS` is unauthenticated; CORS headers appear
only when configured. `clientRequestId` is stored in the run checkpoint (`lastClientRequestId`)
and in `argos.idempotency` (24 h TTL); the lookup + create share one commit, so concurrent
repeats return the same `{runId, taskId}`. A gate replay is idempotent by
`(gateId, decision, clientRequestId)`. The `argos.runs` singleton indexes every run id in the same
commit that creates the run task, including after-task children and retry clones.

### CLI

`bin: { "argos": "dist/index.js" }` with a shebang; `npm run build` runs a root `postbuild` that
`chmod +x`es it. `serve` is a **dynamic import**, so `argos run` never loads the durable host.

| Command | `--json` shape | Exit |
|---|---|---|
| `argos validate [path]` | `{valid, playbooks:[{id,file,hash}], errors:[{file,stepId,code,message}], warnings:[{file,stepId,code,message}]}` (one `errors[]` entry per schema issue; warnings never change `valid`) | 0 valid or warnings only, 2 invalid, 1 usage |
| `argos chart [path] [--playbook <id>] [--format mermaid\|json] [--direction LR\|TB] [--out <file>] [--run <id>]` | `{playbooks:[{id,hash,graph}]}`; with `--run`: `{runId, graph}` whose nodes carry `status`/`tone` (`--json` implies `--format json`; default prints fenced Mermaid) | 0, 2 `playbook_invalid`/`playbook_missing`, 1 usage, 3 unreachable (`--run` only) |
| `argos run <playbook> --input k=v [--cwd] [--isolation] [--executor <id>]` | `{runId, taskId}` | 0, 2 when refused, 1 for an unknown `--executor` (no request) |
| `argos ls [--schedule <id>]` | `{runs: RunSummary[]}` (newest first; `--schedule` keeps the runs whose `trigger.scheduleId` matches) | 0 |
| `argos status <runId>` | `RunDetail` | 0 |
| `argos gates` | `{gates: GateSummary[]}` (pending only) | 0 |
| `argos decide <runId> <gateId> <decision> [--comment]` | `GateDecisionResponse` | 0 |
| `argos cancel <runId>` | `{runId, status}` | 0 |
| `argos retry <runId> <stepId>` | `{runId, taskId}` | 0 |
| `argos fork <runId> <stepId>` | `{runId, taskId}` (a new `runId`, with `forkedFrom`) | 0, 2 `model_unavailable`, 1 otherwise |
| `argos rm <runId>` | `{runId, status, worktree?}` | 0 |
| `argos worktree rm <runId> [--force] [--delete-branch]` | `{runId, path, removed, branchDeleted}` | 0 |
| `argos worktree gc --older-than <dur> [--dry-run] [--force] [--delete-branch]` | `{removed: [{runId, path, branchDeleted}], skipped: [{runId, reason}], orphans: [path]}` | 0 |
| `argos schedule add <playbook> --cron <expr> [--id] [--tz] [--cwd] [--input k=v]… [--isolation none\|worktree] [--executor <id>] [--overlap skip\|allow] [--catch-up all\|0\|<n>(s\|m\|h\|d)] [--keep <n>\|all] [--paused]` | `ScheduleDetail` | 0, 1 usage |
| `argos schedule ls` | `{schedules: ScheduleSummary[]}` (sorted by id) | 0 |
| `argos schedule show <id>` | `ScheduleDetail` | 0 (`schedule_unknown` exits 1) |
| `argos schedule edit <id> [--cron] [--tz] [--cwd] [--input] [--isolation] [--executor] [--overlap] [--catch-up] [--keep]` | `ScheduleDetail` | 0, 1 usage with no flag |
| `argos schedule pause <id>` / `resume <id>` | `ScheduleSummary` | 0 |
| `argos schedule run <id>` | `{runId, taskId}` | 0 (`run_active` while the live run still runs) |
| `argos schedule rm <id>` | `{id, removed: true}` | 0 |
| `argos db stats` | `DbStats` (size/WAL/pages, row counts by kind, runs, receipts) | 0 |
| `argos db purge --older-than <dur> [--dry-run] [--vacuum]` | `DbPurgeResponse` (`removed`, `skipped`, `tasksRemoved`, `receiptsRetired`, `vacuumed`, `before`/`after` sizes) | 0, 1 usage without `--older-than` |
| `argos db vacuum` | `{vacuumed: true, before, after}` | 0 |
| `argos hc templates list [--dir <path>] [--json]` | `{dir, packs:[{name, version, program, programSha256?, link?, templates:[{name,file,command,minStepTimeoutMs,present}]}]}` | 0, 1 usage, 2 refusal |
| `argos hc templates install [pack …] [--from <dir>] [--link] [--force] [--dry-run] [--dir <path>] [--json]` | the `list` shape plus `{manifest, dryRun, unchanged, writes: string[], links: [{path,target}], warnings: string[]}` | 0, 1 usage, 2 refusal |
| `argos hc templates uninstall <pack …> [--prune] [--dry-run] [--dir <path>] [--json]` | `{dir, packs, manifest, dryRun, unchanged, removed: string[], kept: [{path,reason}]}` | 0, 1 usage, 2 refusal |
| `argos hc templates verify [--require-server] [--dir <path>] [--json]` | `{dir, server:{reachable, templates: string[] \| null}, packs:[{name, version, templates:[{name,file,present,executable,hashMatches,inServer:boolean\|null,status,messages}]}], ok, warnings, errors}` | 0 (warnings-only included), 1 usage or a broken install, 2 refusal, 3 only with `--require-server` |
| `argos rex agents add <name> --argv '<json array>' [--cwd <dir>] [--input terminal\|file] [--prompt-arg <arg>] [--force] [--dry-run] [--home <dir>] [--json]`, `ls [--home <dir>] [--json]`, `rm <name> [--dry-run] [--home <dir>] [--json]` | `add`: `{home, path, dryRun, agent}`; `ls`: `{home, agents:[{name, argv, cwd?, input, promptArg?, executable, source}]}` (a definition that cannot be read carries `file` + `error` instead of `argv`); `rm`: `{home, name, path, dryRun, removed}` | 0, 1 usage, 2 refusal (`agent_exists`, `agent_invalid`, `agent_unknown`) |
| `argos serve [--port] [--home] [--default-executor <id>]` | `{port, home, pid}` | 0 |
| `argos doctor [--home] [--port]` | `DoctorReport` | 0 (report), 1 old Node |

Human output is concise; JSON is pretty-printed (except `serve`, one compact line). Global exit
codes: **0** ok, **1** usage/runtime, **2** validation failure, **3** unauthorized/unreachable.
`argos run` with no server prints "start it with `argos serve`" and exits 3; it never opens
SQLite. `argos doctor` works without a server (storage path/modes, schema version, port, Node
check) and adds `/info` data when reachable, including a `schedules` check (enabled/paused/refused
counts and the earliest `nextFireAt`, red when an enabled schedule's `lastFire.status` is
`refused`) and an `hc templates` check (installed templates vs the running server's roster, a pack
behind the binary's version, `not installed; run \`argos hc templates install\``, or one of the
"cannot tell" variants; it only exists when a server answered) — the `DoctorReport` shape itself is
unchanged. `argos serve` retries `ArgosHost.open`
once on a transient failure, never on `storage_locked` or `executor_unavailable`, and closes
server → host → Paseo/hc clients on SIGINT/SIGTERM. It builds the registry — `paseo` always, `hc`
only when `hello`/`server.status` answer inside 5 s (else one warning and `hc` is omitted, never a
startup failure) or when `ARGOS_FAKE_EXECUTOR=hc` selects the fake — and prints one stderr line
naming it in registry order, `hc` first (`[argos] executors: hc (default), paseo`). Without
`--default-executor`/`ARGOS_EXECUTOR`, the default is `hc` as soon as its adapter registered and
`paseo` otherwise (the one executor the registry always carries), so a machine with no herdr-core
starts the same server it always did. It prints one stderr line per fire outcome,
`[argos] schedule <id> <iso> <status> run <runId>` (or the error code / missed count), and never an
input value. `--default-executor <id>` (else `ARGOS_EXECUTOR`, else the preference above) is refused
locally when the value is not an executor at all (exit 1, nothing opened) and by `ArgosHost.open`
(`executor_unavailable`) when the id is known but unregistered. `ARGOS_FAKE_PASEO=1` selects the
deterministic Paseo executor/fake catalog and `ARGOS_FAKE_EXECUTOR=hc` the deterministic herdr-core
port; both are test-only.

`argos schedule` fills the two values that must not depend on the server: `cwd` is the resolved
`--cwd` (else the CLI's own cwd) and `tz` is `--tz` (else the CLI process zone), so an unattended
run means the same thing on any machine. `--input` values are strings; `--isolation`, `--overlap`,
and `--keep` are refused locally (exit 1, no request sent), while a malformed `--catch-up` is sent
as typed and refused by the server with `invalid_request`. Every schedule command is an HTTP call:
the CLI never opens SQLite and never arms a timer.

`argos hc templates` is the one command family that writes into a directory Argos does not own
(hc's templates dir), and it is deliberately offline: `node:fs` plus one HTTP question to `argos
serve` (`verify`), no hc socket, no SQLite, no spawned process. A bare `install` writes both bundled
packs (`claude`, `smoke`); `--from <dir>` installs a pack an operator wrote; `--dry-run` prints the
same plan the real run applies and writes nothing; `--force` overwrites an `.md` this pack does not
own; `--link` symlinks the program instead of copying it and records the target in place of
`programSha256`; `--prune` lives on `uninstall` and removes only the program directories of the
packs named there (a live terminal may still be running the old one, so `install` never prunes).
`.md` files go in the templates dir and the program plus `packs.json` under `$ARGOS_HOME/hc/packs/`;
a refusal is exit 2 (`template_conflict`, `pack_unknown`, `pack_missing`, `pack_invalid`,
`manifest_invalid`, `node_too_old`, `invalid_floor`, `unsupported_protocol`, `link_unsupported`,
`program_missing`, `pack_duplicate`) and writes nothing.

## Playbook editor

`/ui/playbooks` is the editor, and `PUT /playbooks/file` is the only route in Argos that writes a
repository file. Three routes sit beside `GET /playbooks` in `rpc/server.ts`, each scoping to a
`cwd` and a `file` (query parameters for the `GET`, a strict JSON body for `POST`/`PUT`); `cwd`
passes `validateRunCwd` and `file` is never trusted:

| Route | Behavior |
|---|---|
| `GET /playbooks/file?cwd=&file=[&graph=1]` | `readPlaybookFile` (`rpc/playbooks.ts`): the raw YAML, the sha256 of those same bytes, the loader's verdict, its warnings, and the graph on request. A file that does not load is still `200` with `valid: false` and `errors[]` |
| `POST /playbooks/validate` | `validatePlaybookBuffer`: the verdict for a buffer against the file's identity, writing nothing — the loader is the only validator |
| `PUT /playbooks/file` | `writePlaybookFile`: containment → read-only → cap → digest → verdict → atomic write, in that order, so no future route can write before validating |

`rpc/playbook-write.ts` owns the containment: `discoverPlaybooks(cwd, home)` is the only source of
truth, the request's `realpath` must equal one entry's, an `lstat` re-check refuses a symlink or a
non-file, and only when the resolved path is inside the repository is the file writable (a
symlinked playbooks root is listed and readable, never writable); the playbook id comes from the
matched entry, never from the request. Anything else is `invalid_request`.

- **Writable roots.** A save may replace only a file discovery lists under `<cwd>/.argos/playbooks`
  or `<cwd>/.paseo/plugins/playbooks` **whose resolved path is inside the repository's real tree** —
  the root label alone is not enough, so a symlinked playbooks root is listed and readable but never
  writable. A `<home>/playbooks` entry is listed and readable too, and a `PUT` to it (or to any
  non-writable root) is `invalid_request` naming the file (`PlaybookTarget.writable`).
- **Size cap.** `PLAYBOOK_TEXT_LIMIT` = 512 KiB (`rpc/contracts.ts`) applies to read, validate, and
  save; the request body cap stays 1 MiB.
- **The digest precondition.** `baseSha256` (`/^[0-9a-f]{64}$/`) is mandatory — the sha256 of the
  bytes the buffer was edited from. A mismatch is `playbook_conflict` (409) with
  `details.reason = "changed"`; a file that is gone is the same code with `details.reason =
  "deleted"` (`PLAYBOOK_CONFLICT_REASONS`). So two tabs cannot silently overwrite each other.
- **The write.** Atomic: a sibling `<file>.argos-tmp-<16 hex>`, then `rename` over the target, so a
  reader sees the old playbook or the new one; the existing mode is kept (an explicit `chmod`, since
  `writeFileSync`'s mode goes through the umask) and the temp file is removed on any failure. An
  invalid buffer is `playbook_invalid` (422) with `details.file`, `details.stepId`, and
  `details.issues[]`, and writes nothing; warnings never block a save. The success body carries the
  digest of the bytes just written, so a second save can chain it.
- **Issue detail on the listing.** `GET /playbooks?issues=1` adds `issues[]` to each `errors[]`
  entry, capped at `PLAYBOOK_ISSUE_LIMIT` = 20. It is opt-in like `graph=1`: without the flag the
  body is byte-identical to the pre-editor listing, and `ARGOS_RPC_VERSION` stays `1`.
- **No trace.** The server adds no log line for a save and logs neither playbook content nor a
  refused path; Git is the audit trail (see [`docs/architecture.md`](docs/architecture.md#security)).

## Tests

```sh
npm test                                        # all workspaces, excludes e2e and perf
npm run typecheck
npm run test:e2e                                # build + real SIGKILL/restart
npm run test:perf                               # wall-clock budgets, no build needed
npx vitest run --project core packages/core/test/durable
npx vitest run --project core packages/core/test/paseo
npx vitest run --project core packages/core/test/rpc
npx vitest run --project cli
npx vitest run --project web
```

Fixtures: `test/fakes/clock.ts` (fake `now()`/timers), `test/fakes/executor.ts` (agents keyed by
`requestId`, scripted completion, captured prompts/feedback), `test/fakes/paseo.ts` (a labelled
daemon fake with quota, handover, and `blockCreate`), `test/fakes/hc.ts` (a call-by-call
`HcPort`: terminals, statuses, turns, exit codes, label filtering, injectable kinds, and a
`forget()` that models a lost terminal), `test/fakes/rex.ts` (the same for `RexPort`: sessions,
labels, `newBlock` payloads, per-block records/`last_exit`/screen, `forgetBlock()` for the handover,
`duplicateLabel()` for an ambiguous scan), `test/support/git.ts` (temp repo + local bare
origin), `test/fixtures/{compat,aliases,invalid,subplaybook,precedence,when,discovery,scripts}`.
The durable suite covers home/db modes and pid single-writer, mirror-vs-checkpoint equality,
checkpoint byte identity, diamond/reopen with one agent per step, crash inside `launch` adoption,
timeout + retry, gate open/sleeping, one-writer decisions, pending gate survival, loop-limit
approve/reject, gate feedback, after-tasks, scripts (exit 75, timeout, kill, env, resolution),
script pinning (pins at start, `script_changed` on edit/delete/resume, `script_repinned` on retry,
after-task copy, pre-pinning records), `fork` (new run id, edited prompt reaching the executor,
prefix preserved and parent untouched, `forkedFrom` + `forked_from`, gates/loops/trigger/deadline
dropped, `definition_conflict` inside/outside the closure, script re-pin, fork worktree from the
parent branch), `definition-freeze` (a new start reads the edited YAML while a parked loop-limit
gate and a `retry` keep the frozen IR), worktrees, `readonly_violation`, `db` (stats against the
real encoded tables, purge window/`active`/`dryRun`/worktree reporting, task-row reclamation, the
receipt TTL path, `invalid_request` for injected storage, vacuum survival), and the scheduler:
`schedule-docs` (strict/hydrating documents, bounded `fires`/`runIds`, `scheduleRunId`),
`schedules` (CRUD, duplicate/limit refusals, the dry check), `schedule-runner` (arm/disarm, tick
order, cache), `schedule-fire` (one commit, guards, adopt-existing, run-now, refusal,
fire-time reload, announcement), `schedule-retention` (`keep`, live/worktree skips, failures
swallowed), and `run-request` (the shared resolve plus prepare/commit parity with `POST /runs`).
`test/schedule/` covers the pure `model` (ids, bounds, `catchUp`/`keep` normalization) and `next`
(`parseScheduleSpec`, `nextFireAfter`, `dueFireTimes`, DST in America/New_York, Europe/Berlin,
Asia/Saigon). The Paseo suite covers
create arguments, adoption with zero extra creates, `launch_uncertain`, handover, quota
fallback/exhaustion, `invalid_output`, fenced JSON fallback, and `model_unavailable`. The hc suite
(`test/hc/`) covers the endpoint-resolution matrix over a real local socket, JSON-RPC
correlation/timeout/close, the `kind` table, the catalog, launch adoption (label then `name_taken`),
prompt delivery at `turn === 0`, `blocked`/`done`/exit-code status mapping, fenced-output parsing
and `invalid_output`, one handover then `agent_missing`, `executor_unreachable` at launch vs a parked
poll, kill-before-`rm` on settle, the production-side fake's block/release knobs and file-backed
restart adoption, and the adapter's isolation rules. The rex suite (`test/rex/`) covers the
hand-built WebSocket client (handshake, masking, fragmentation, correlation, timeout, close, the
message cap) over a local socket, the `code` table, the `api_revision` gate, the agent catalog,
launch/adoption (`shell: ""`, `exit.on_completion: false`, one `newBlock`, `launch_uncertain` on an
unreadable or ambiguous scan), status/collect (`blocked`, `done`, `error`, `last_exit`, one
`format`, one `closeBlock`), both prompt modes and the 24 h sweep, the handover, and — through
`test/rex/fake.test.ts` — the production fake's block/release knobs and file-backed restart
adoption. `test/rex/docs.test.ts` reads `docs/rex.md` and `AGENTS.md` and fails when an agent name
pattern, a directory or file name, the `api_revision` range, a prompt-file shape, an environment
name the code reads, or an `argos rex agents` form drifts from `src/rex/`. The RPC suite
covers auth, idempotency, SSE, retry, gates, response projection, and the `/schedules` routes
(codes, statuses, projections); `test/rpc/db.test.ts` runs `/db/stats`, `/db/purge` (dry then
real), `/db/vacuum`, and the 404/401 cases over a file-backed host. The web suite (`packages/web`) covers the API client (schema validation, stable codes, the 401 hook),
the SSE client (frames, malformed payloads, capped backoff), the run/detail reducers, the typed start
form, the list query round trip in the URL (`lib/list-query.test.ts`), the timeline list (day sections,
`Load more`, the scope rail, the facet selects, the order toggle), and component rendering of the run
page, gate card, and start dialog in jsdom (`test/setup.ts`, wired by `setupFiles`, carries the
jsdom polyfills Bits UI and sonner need and does nothing under the default `node` environment); the web
import-graph test pins its core subpaths. The CLI suite covers validate exit codes, golden JSON shapes (including
`ls-schedule`, every `schedule-*` command, and `db-stats`/`db-purge`/`db-purge-dry`/`db-vacuum`),
the no-storage import graph, the fire-line
formatter, a real-serve sentinel, and the npm channel (`test/publish.test.ts`: manifest metadata
and lockstep versions, byte-identical `LICENSE` copies, the release workflow order, `templates` in
`files` with both packs and a `node --check` over the packed `.mjs`, and
`scripts/check-version.mjs` accepting a matching tag, refusing a mismatched one, and passing on a
branch). The hc template packs have their own suites in `packages/cli/test/packs/`: `pack.test.ts`
(the strict `pack.json`/manifest schemas, the marker round trip, command quoting, and every
`planInstall`/`planUninstall` rule — dry run is the plan the real run applies, idempotence, version
dir bump, collision refusal, `--force`, `--link`, `--prune`, refusals write nothing — plus the test
that reads `docs/hc-templates.md` and fails when its template table drifts from the two
`pack.json` files), `claude-step.test.ts`/`smoke.test.ts` (the shipped programs against a fake
`claude`: OSC order, exit 0/2/3/75/124, one fenced block, the quota wait, the watchdog, the JSONL
log line, SIGTERM — plus the raw-mode prompt reader under a real pty, driven through `script` in
both of its flag forms, `pty.ts`), and `assets.test.ts` (`node --check`, `node:`-only imports, frozen template
data). `test/hc-command.test.ts` covers the four `argos hc templates` subcommands (exit 0/1/2/3,
`--json` shapes, temp-dir isolation, an unchanged filesystem under `--dry-run`, and `verify`
ok/stale/unreachable with and without `--require-server`), and `test/json-shapes.test.ts` pins the
`doctor` `hc templates` check.

**E2E (`packages/core/test/e2e/kill-restart.test.ts`, `npm run test:e2e`).** Spawns the built CLI
with a temp `ARGOS_HOME` and `ARGOS_FAKE_PASEO=1`:

1. *Kill mid-step*: 3-step playbook; the fake holds step 2 `running`; poll `argos status --json`
   and the fake ledger until step 2's agent exists; `SIGKILL`; create the release file; restart;
   wait for `completed`. Asserts one creation per step across both lifetimes (ledger length 3,
   distinct request/agent ids, step 3 created by the second pid), the same run id, and one attempt
   per step.
2. *Gate restart*: wait for `argos gates --json` to show a pending gate; `SIGKILL`; restart; the
   same gate id is still pending; `argos decide <runId> <gateId> approve --comment …`; assert the
   run completes and the decision/comment survive; a later decide is `run_terminal`.
3. *Schedule fire across `SIGKILL`*: add a 1-step schedule (`* * * * *`, `--tz UTC`, `--cwd` the
   temp repo), read `nextFireAt` from `argos schedule show --json`, `SIGKILL` **before** that
   instant, wait until the wall clock passes it, then restart on the same home and port. Waits for
   `argos ls --schedule <id> --json` to show exactly one run whose `trigger.fireAt` is that
   instant and whose ULID time prefix decodes to it (the random part is not hard-coded).
   `SIGKILL` + restart once more, then asserts: still one run for that fire time, one ledger
   creation per step of that run (`only:1`), `schedule show` reports `lastFire.status =
   "started"` for that fire time with a later `nextFireAt`, and the restarted server's stderr
   carries exactly one `[argos] schedule <id> <iso> started run <runId>` line.
4. *Delay restart*: a `kind: delay` step is `SIGKILL`ed halfway through its pause; the restarted
   server finishes it at the originally committed instant (one attempt, elapsed ≥ the delay and
   < 1.4×), not from zero.
5. *hc restart* (`executor: hc`, `ARGOS_FAKE_EXECUTOR=hc` + `ARGOS_FAKE_HC_DIR`): a 2-step playbook
   whose steps target `hc/claude`; the fake holds step 2 `working`; poll `argos status --json` and
   the hc creation ledger (`fake-hc-launches.jsonl`) until step 2's terminal exists; `SIGKILL`;
   create the release file; restart on the same home and port; wait for `completed`. Asserts the
   startup line names `hc (default), paseo` (the fake hc adapter registered, so the registry order
   and the preference agree), the run's `executor` is `hc`, the same run id, exactly
   one `terminal.run` per step across both lifetimes (distinct request ids/names/addresses, both
   created by the first pid, names `argos-<16 hex>`, request ids `argos:<runId>:<stepId>:1`), and
   that the Paseo fake created **no** agent.
6. *hc pack dry run*: `argos hc templates install --dry-run --json` in a temp `$ARGOS_HOME`, `HOME`,
   and `XDG_CONFIG_HOME`, with a recursive before/after snapshot of the temp root. Asserts nothing
   was created anywhere (not even the templates dir), `dryRun: true`, the resolved `dir` is the
   temp `XDG_CONFIG_HOME/herdr-core/templates`, and the plan names both programs and all five
   `.md` files. No server and no real core: the manual `smoke` run in `docs/hc-templates.md` is the
   real-machine proof.
7. *rex restart* (`executor: rex`, `ARGOS_FAKE_EXECUTOR=rex` + `ARGOS_FAKE_REX_DIR`): a 2-step
   playbook whose steps target `rex/claude`, with a `claude.json` agent definition in the temp home;
   the fake holds step 2 `working`; poll `argos status --json` and the rex creation ledger
   (`fake-rex-launches.jsonl`) until step 2's block exists; `SIGKILL`; create the release file;
   restart on the same home and port; wait for `completed`. Asserts the same run id, the run's
   `executor` is `rex`, exactly one `session.new_block` per step across both lifetimes (distinct
   labels, both created by the first pid, request ids `argos:<runId>:<stepId>:1`), and that
   `fake-hc-launches.jsonl` and `fake-paseo-launches.jsonl` were never created. The startup line is
   `[argos] executors: rex, paseo (default)`: `ARGOS_FAKE_EXECUTOR` selects exactly one fake, so
   `hc` is absent and `paseo` — the entry the registry always carries — is the default.
8. *continue in the same agent* (`continue: { max: 2 }`, `ARGOS_FAKE_PASEO_OUTAGE_STEP`): a one-step
   Paseo-fake playbook whose agent reports one outage and then succeeds. Asserts the run is
   `completed`, exactly one creation for the step (a continue never launches), one send in
   `fake-paseo.json`'s bounded ledger, one `continue` history event, one attempt, and
   `attempts[0].continues === 1`.

All eight scenarios clean up every child (`SIGTERM` then `SIGKILL`) and temp directory in
`afterEach`; A, B, D, E, F, G, and H time out at 120 s and C at 180 s (it may wait a whole minute
boundary), with 60 s per wait.

## Pinned dependency versions

Exact versions only — no `^` or `~`. Upgrades are an explicit PR that must keep the durability
suite green.

| Package | Version | Where | Why |
|---|---|---|---|
| `@earendil-works/pi-durable` | `1.7.0` | core | durable task host |
| `@earendil-works/chord` | `1.7.0` | core | pinned alongside pi-durable |
| `@earendil-works/pi-ai` | `1.7.0` | core | exact version pi-durable depends on |
| `@getpaseo/client` | `0.15.4` | core | Paseo adapter / RPC client |
| `croner` | `11.0.0` | core | cron next-fire calculator; it never arms its own timer |
| `typescript` | `7.0.2` | root dev | compiler |
| `vitest` | `5.1.0` | root dev | test runner |
| `@types/node` | `26.6.6` | root dev | Node types |
| `yaml` | `2.9.1` | core | playbook parser |
| `zod` | `4.6.7` | core, cli | schema, RPC contract, pack/manifest schemas |
| `tailwindcss` | `4.3.5` | web dev | utilities for every component; nothing is hand-written |
| `@tailwindcss/vite` | `4.3.5` | web dev | the Vite plugin that compiles the one CSS entry |
| `tailwind-variants` | `3.3.1` | web dev | `tv()` behind the vendored `button`/`badge` variants |
| `bits-ui` | `2.22.0` | web dev | the one behaviour escalation: the vendored `ui/dialog` primitive |
| `@internationalized/date` | `3.12.4` | web dev | non-optional peer of `bits-ui`; pinned so npm cannot hoist a range |
| `clsx` | `2.1.1` | web dev | `cn()` half one: conditional class joining |
| `tailwind-merge` | `3.7.2` | web dev | `cn()` half two, so a caller's class beats a variant's conflicting utility |
| `tw-animate-css` | `1.4.0` | web dev | `animate-in`/`fade-in-0`/`zoom-in-95`, which the vendored dialog names |
| `svelte-sonner` | `1.2.3` | web dev | the second escalation: `ui/sonner` behind `state/toasts.svelte.ts` |

A transitive copy is not pinned and only ever moves inside its parent's range: `ws` is a peer of
`@earendil-works/chord` (exact `8.21.0` in `1.5.2`, `^8.21.0` from `1.6.1`), so bumping the trio is
what lets the lockfile carry a patched `ws` (2026-12-01's GHSA-37g9-w4hg-h9qr is `high`, and
`npm audit --audit-level=high` gates CI and the release); run `npm update ws` after a bump if the
installed copy is still the old one.

## Known limitations and deviations

- **No exactly-once across the daemon boundary.** At-most-once launch *attempt* + label
  reconciliation; a daemon that cannot filter labels yields `launch_uncertain` rather than a
  duplicate. A `paseo_unreachable` at launch parks the step and re-enters the same adopt-or-create
  call until the step deadline (then fails with that code), exactly as a poll-time outage parks; a
  `launch()` that hangs without throwing is not bounded by that deadline.
- **Gate role deciders are metadata only.** `decider: {by: role}` is parsed/validated/preserved,
  but v1 gates always wait for an external decision (CLI/web UI/HTTP). Human gates and loop-limit
  gates are fully implemented.
- **Manual after-tasks have no RPC route.** `ArgosHost.startAfterTask` exists and is tested, but
  the v1 HTTP surface does not expose it; `auto` after-tasks run normally.
- **`concurrency_limit` and `loop_limit` are reserved codes.** Over-cap ready steps are parked as
  `ready` (no error), and `max_loops` opens a gate rather than throwing `loop_limit`.
- **Local retries are not separate run-record attempts.** The run record shows one dispatch per
  child task; the step checkpoint/history shows each local attempt.
- **Read-only detects, it does not prevent** (created-and-deleted files, same-entry untracked
  directories, ignored paths; see `docs/compat.md`). A script can delete untracked files later
  steps needed; the engine does not sandbox scripts.
- **Script pinning detects, it does not prevent (R4).** The hash is compared immediately before
  the spawn, so a writer that changes the file between the check and the `exec` is not stopped
  (and a script can still change its own file while it runs). A run also cannot use a script an
  earlier step creates: pins are resolved at `startRun`, so such a script is `playbook_invalid`
  at start (commit it instead).
- **Script environment is deny-by-default (R1).** A script no longer inherits `NODE_OPTIONS`,
  `SSH_AUTH_SOCK`, `GIT_*`, `CARGO_HOME`, or any other name its playbook does not grant, and
  Argos' own configuration (`ARGOS_HOME`, `ARGOS_PORT`, `ARGOS_PASEO_PASSWORD`, …) is never passed
  even when the step names it. `env: ["*"]` restores the old inherit-everything-that-is-not-secret
  behavior (`argos validate` then warns `env_inherit_all`); see `docs/compat.md` rows 21 and 30.
- **A fork cannot carry uncommitted worktree changes.** An isolated fork's checkout is cut from the
  parent's committed branch head (`argos/<parentRunId>`), so a dirty parent worktree stays behind
  for inspection instead of being copied. Nothing is fetched, and the source checkout's dirtiness
  is deliberately not checked (a normal isolated start still refuses it with `worktree_base_dirty`).
- **A fork needs a terminal parent and cannot change inputs.** Fork while a run is parked at a gate
  is `run_terminal` (cancel first), `--input` overrides are not accepted (that is a new run), and
  `after`-task edits are refused (`definition_conflict`) because a fork only rewrites the main
  graph.
- **A fork resets loop counters deliberately.** `retry` keeps them; a fork is a fresh attempt, so an
  operator can bypass a `max_loops` gate by forking. The gate is a human checkpoint, not a security
  control, and fork is an authenticated operator action.
- **`forkedFrom` may dangle.** `argos rm <parent>` retires the parent document while a fork keeps
  naming it; the reference is rendered as stored and never resolved.
- **Worktrees are never cleaned up automatically**; a failed/violating step leaves its worktree
  for inspection, and cleanup is the manual `argos worktree rm` / `argos worktree gc` pair (FR4).
  gc only *reports* a directory under `<home>/worktrees` that no run index entry claims.
- **Database cleanup is manual and windowed.** Nothing prunes storage on a timer; `argos db purge`
  removes terminal runs older than the window you name, and `argos db vacuum` compacts the file.
  Three things survive a purge: retired document rows (`retired_at`, small metadata), the terminal
  task rows of runs you have not purged (they are the checkpoint of a run that still exists), and
  expired idempotency receipts only up to the next purge. `argos.sqlite-wal` is truncated by
  `vacuum`, not by the backoff of ordinary traffic.
- **Nothing fires while `argos serve` is down.** The timer lives in that process; the next start
  applies the catch-up rule once per schedule instead of replaying every missed fire time.
- **A schedule is unattended execution as the operator.** Only token-authenticated RPC (CLI or
  HTTP) creates, edits, or runs one; the web UI has no schedule screen. `cwd` is
  validated at add/edit and again at every fire, scripts are pinned and re-hashed as for any run,
  and the document never stores environment values — but the work itself runs as the local user.
- **An aborted fire can leave an orphan worktree.** A fire that cuts `<home>/worktrees/<runId>`
  and then aborts in its commit (a pause, edit, or delete landed meanwhile) leaves that directory
  with no run to claim it; `argos worktree gc` reports it as an orphan.
- **A scheduled run uses whatever `origin/<base>` holds** when `isolation: worktree` fires,
  with no operator present to choose a base; the run record's frozen IR/hash is still what runs.
- **The model check can be skipped for schedules.** Without a loaded provider catalog (`argos
  serve` could not reach Paseo at startup) `add`/`edit`/a fire cannot refuse `model_unavailable`,
  exactly as with `POST /runs`; the run fails inside its first step instead.
- **Retention never removes a worktree.** A run whose checkout directory still exists is skipped
  by `keep` and retried after the next fire, so the operator must `argos worktree rm`/`gc` first.
- **No migration** from spec 02, paseo-playbooks run state, or pre-Phase-8 run indexes
  (pre-release; no migration path).
- **Paseo SDK limitation.** `waitForFinish()` exposes text but no structured JSON value, so the
  production port relies on the fenced-JSON fallback when a provider ignores `outputSchema`.
- **hc completion depends on the program's own status report.** herdr-core learns that work
  finished from the program's OSC 7501 report, so a template whose command never reports status
  never looks done: its step runs to its deadline and fails `step_timeout`. The step deadline (and
  a human typing in the terminal) is the bound; there is no completion-marker fallback in v1. A
  `blocked` program is reported as `running`, never as a gate.
- **hc has no structured-output channel or provider counters.** A step that declares `outputs`
  relies on the appended "end with one fenced JSON block" instruction, and `usage`/COST stays
  absent for hc steps.
- **`continue` is Paseo-only today.** `StepExecutor.continue` and the durable protocol are
  executor-neutral, but only the Paseo adapter implements the send; an `hc` or `rex` step that
  declares `continue` is refused `executor_unavailable` **before any task** (start, schedule dry
  check, fork, retry, and `startAfterTask`; an `auto` after-task child has no check of its own and is
  covered transitively by the start's scan of `ir.after`), never a silent no-op. A spent budget, an
  absent `continueReason`, or a substrate refusal falls back to today's retry/`step_failed` path, and
  a continue never extends the step deadline or consumes `retries`.
- **A down herdr-core is omitted from the registry, not retried.** `argos serve` probes once at
  startup: when the core is unreachable or speaks another protocol generation, `hc` is not
  registered and a run pinned to `hc` (or a schedule that pins it) is refused
  `executor_unavailable` until the server is restarted with a reachable core. A core that goes
  down mid-run is `executor_unreachable` in both phases: a poll-time failure parks to the step
  deadline, and a launch-time failure parks and retries the same adopt-or-create call (adopting a
  terminal the failed call already created) until the same deadline.
- **A playbook that targets Paseo must pin `executor: paseo`.** The server default is now `hc`
  whenever a core answered at startup, so a playbook with no `executor:` key anywhere starts on
  `hc` — and a step targeting a Paseo `provider/model` is then `model_unavailable` (the check names
  the missing `hc/<...>` targets) before any task. That is a refusal, never a silent run on the
  wrong substrate. Pin `executor: paseo`, `defaults.executor: paseo`, or start the server with
  `--default-executor paseo` for a Paseo-only repository; a declared `paseo` is honoured, because
  absent means the server default and present means the declared id. A sub-playbook's own
  `executor:` never wins (its steps run on the parent's substrate) and is reported as
  `executor_ignored`; a machine without a reachable core still defaults to `paseo` on its own.
- **hc runs as the operator.** The socket is same-user trust and a terminal program has the user's
  filesystem access. Since `hc` is the server default when a core answers, that access is the
  default posture: install herdr-core only where you want its terminals to do the work, and run
  `argos serve --default-executor paseo` where you do not. The server can be pinned per run, per
  playbook, or per schedule (see `docs/architecture.md#security`).
- **A rex run must pin `executor: rex`.** The server default is `hc` (else `paseo`), so a playbook
  with no `executor:` key anywhere starts on the server's substrate and a `rex/<name>` target is then
  `model_unavailable` before any task. Pin `executor: rex`, `defaults.executor: rex`, or start the
  server with `--default-executor rex`. `ARGOS_FAKE_EXECUTOR=rex` registers only that substrate,
  never a registry of fakes (so `hc` is absent in that mode and `paseo` is the default).
- **Rex adoption is label-only.** Rex has no key/value labels and no server-side filter: adoption is
  one `session.list` → `session.attach` → `session.list_blocks` scan matching the single label
  `argos-<runId 12>-<stepId 24>-<attempt>-<digest 12 hex>`, and the measured `idempotency_key` is a
  no-op on preview.25 (two back-to-back calls with one key created two blocks). The crash window is
  therefore weaker than on `hc`: a scan that cannot run, or two blocks on one label, is
  `launch_uncertain` naming what it saw, never a blind relaunch, and a label match whose cwd/argv
  differ is adopted anyway with the mismatch named in the attempt `detail`.
- **Rex completion is program-reported.** A program that never reports status (`done`/`error`) and
  never exits runs to its step deadline and fails `step_timeout`, exactly as on `hc`. A `blocked`
  program is reported as `running` with a `blocked: <msg>` detail, never as a gate, so the step
  deadline is the bound.
- **Rex reports no provider counters**, so `usage`/COST stays absent for a rex step (the `hc` rule)
  and nothing is estimated.
- **A Rex program runs in the operator's login-shell environment.** `shell: ""` — never `"none"`,
  which loses the exit code and prints a login banner into the adopted screen — means the user's
  startup files apply, so `PATH`, prompts, and any exported variable are the shell's. A step's
  `env:` grants belong to `argos.script` and cannot reach a Rex program (there is no env channel at
  all), so what a Rex agent sees is the login shell's environment, not the playbook's grants.
- **A cancelled rex run's prompt file is swept by the next launch.** `collect` removes a `file`-mode
  prompt file, but a cancelled run never reaches `collect`; the file stays (`0600`, unreadable to
  anyone but the operator) until the next launch removes `*.txt` files older than 24 h. The same
  sweep collects the `.txt.argos-tmp-<pid>-<n>` sibling an interrupted write leaves behind.
- **A pack upgrade affects only terminals created afterwards; a run is never pinned to a program
  hash.** Unlike a script step (which stores `{path, sha256}` and fails `script_changed`), an hc run
  names a template, and the template names a program path — a terminal that is already running keeps
  the bytes it exec'd. `programSha256` in `$ARGOS_HOME/hc/packs.json` is diagnostic; `verify`
  reports drift and never refuses a run. A new pack version installs beside the old
  `packs/<name>@<version>/`, so installed templates move only when `install` rewrites them. See
  [`docs/hc-templates.md`](docs/hc-templates.md).
- **The web UI covers watching, gates, run controls, and playbook edits, not the operator console.**
  It has no schedules, worktrees, database, or doctor screen, and no run deletion; those stay in the
  CLI. It reads the schedule roster only to label a workflow "in use" — it
  cannot create, pause, or remove one. It renders the same read model as the CLI, so it never shows
  agent prompts or transcripts — a step's log ends at its declared outputs, attempts, and history.
  The gate inbox (`/ui/gates`) is one oldest-first list with no filter, pagination, bulk action, or
  snooze, and it has no API route of its own — it is a client-side join over the shared run list. Its order
  and labels are exact only against a server that projects `GateSummary.createdAt`; an older server
  falls back to `run.updatedAt` per gate, which makes the order approximate because a gated run can
  keep advancing other steps. The rail's `✕` never hides an inbox card: hiding hides list rows, not
  work that waits for a person.
- **The playbook editor is a plain textarea over one file.** No CodeMirror or syntax highlighting
  (the named later upgrade), no create, rename, or delete, no graph preview and no start button, no
  multi-file edit, and no editing of roles, `defaults/main.yaml`, or scripts. A home playbook
  (`<home>/playbooks/*.yaml`) is listed and readable, never writable. Nothing is stored server-side:
  an unsaved buffer lives only in the tab, and Argos keeps no version of a playbook — Git is the
  undo. Saving during a live run is safe by construction (the run holds its frozen IR and hash), and
  a schedule loads the file again at its next fire.
- **Hiding a workflow in the UI is a view preference, not an archive.** `✕` in the rail writes a
  workflow id into this browser's `localStorage`; the workflow keeps its schedule and can still be
  started from the CLI or another browser profile, and the hidden list is not
  shared. The real cleanup for a dead workflow is removing its runs (`argos rm`) or letting
  `argos db purge --older-than` retire them — the rail is derived from runs, so it shrinks when the
  runs go.
- **The timezone choice is per browser and display-only.** It changes labels, log clocks, and day
  headers, never a stored timestamp (records, history, and the API stay epoch ms) and never the
  schedule's `tz`. It is remembered only in this browser, so the CLI keeps its host's zone, and two
  people looking at the same run may legitimately see different hours.
- **The UI is a static SPA that needs a built artifact.** A published CLI carries one in `ui/`; a
  development checkout must `npm run build:ui` and set `ARGOS_UI_DIR` (or run
  `node packages/cli/scripts/copy-ui.mjs`). Without it `argos serve` is API-only with one warning.
- **A browser session dies with the process.** `argos serve` mints one session per start, so a
  restart makes every open tab's cookie stale; the SPA reloads once to obtain a fresh one. The
  cookie is a capability equal to the token (same-user loopback), never broader.
