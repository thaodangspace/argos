# Argos v2 Phase 1 feasibility record — isolated compilation and evaluation

Date: 2026-12-23
Status: **evidence complete on the two tested hosts; Phase 1 is open (not locked); no production dependency or CLI exists.**
Baseline: branch `feat/argos-v2` at `99697c21193780df7f379ed5e53dc1ccfd960383`.
Approved spec: `docs/argos-v2.md`, SHA-256 `9de6ab8a6db713d044bb5051aed597d649ff5c909debdb1653b14e7234fef14e` (matches the plan).

Phase 1 verified: commit `714c34b`, 2026-12-23 (macOS 27.0.1 arm64 and Ubuntu 24.04.5 aarch64 Orb `argos-v2`, Node v26.12.1; 8/8 Phase 1 E2E tests passed on both hosts).

**Historical-scope note (#50, 2026-12-30):** this record preserves the Phase 1–4 evidence for the
former OS-confined helper design (macOS Seatbelt/`sandbox-exec`, Linux namespaces/chroot/seccomp,
trial `probes/isolation.ts`, later renamed `probes/supervised.ts`, and removed
`packages/core/src/v2/platform/isolation.ts`). Under #50 that confinement requirement is
superseded: workflow source is trusted like `hc` workers and can exercise operator authority,
`node:vm` is for deterministic replay and is not a security boundary, compile/schema/replay run
in separate supervised Node helper processes without OS sandboxing, root or AppArmor changes, and
there is no optional sandbox mode or silent fallback. References below to OS confinement/isolation
primitives, `probes/isolation.ts`, `platform/isolation.ts`, `ci-linux-isolation.sh`, AppArmor,
sandbox profiles or unshare are historical records of that trial, not current instructions or
current paths. Retained behavior (minimal environment, bounded protocol, CPU/wall/heap and sampled
workload-tree RSS limits, termination/fail-closed monitoring, import/`Math.random`/`Date`/`Intl`/
`performance` determinism checks, frozen artifacts/history/versions/budgets/resume compatibility,
worker policy and the native home lock) is documented in `docs/v2-security.md`,
`docs/v2-policy.md`, `docs/architecture.md`, `docs/argos-v2.md` and the #50 evidence section in
`docs/v2-release-evidence.md`. Current platform evidence for stock Ubuntu 24.04 remains open.

**Phase 17 scope note (2026-12-24):** the operator approved user scope change making `hc` the only
v2 backend; Paseo and Rex ports (Phases 15–16) are deferred. Earlier Phase 4 probe/policy records
below describe the historical three-executor contract (`hc`/`paseo`/`rex`) used for feasibility
tests; production public operator policy and runtime target validation are now hc-only (see
`docs/v2-policy.md` and `docs/v2-security.md`). The generic adapter registry and an explicit
internal test-only executor seam remain for deterministic test doubles, not operator
configuration. No Paseo/Rex provisioning, real calls or adapters are part of this release.


Round 3 fix (2026-12-23): closed the pre-lock review blockers without weakening any check:

1. **macOS profile is default-deny, not broad-read-plus-denylist.** The old broad
   `(allow file-read*)` and host-tree `deny` list are gone. The profile now grants only the exact
   assets/paths required for the pinned Node runtime (computed from the real Node binary and its
   recursive `otool -L` dependency closure), the per-run work/tool directories, the pinned compiler
   files in compile mode, and narrowly scoped metadata/sysctl permissions. A synthetic sentinel in
   `/Library/Caches` — outside every path the old denylist named — is now refused `EPERM` by the
   confined helper while the unconfined baseline still reads it. The other broad permissions
   (`process-info*`, `mach-lookup`, `ipc-posix-shm`, global `file-read-metadata`, broad
   `sysctl-read`) were removed or narrowed; only `hw.`/`kern.` sysctl prefixes remain.
2. **Linux subprocess denial is now OS-enforced.** Evaluator-class helpers (eval, capability, hang)
   run under a seccomp BPF filter installed by a minimal Python `ctypes` wrapper after `chroot` and
   before `execve` of Node; the filter returns `EPERM` for process-creating `clone` without
   `CLONE_THREAD` (and `fork`/`vfork` on x86_64) and `ENOSYS` for `clone3` (glibc falls back to the
   denied `clone`). It allows `CLONE_THREAD` so Node's own worker threads start. It does not rely on
   a missing binary: a benign existing `/usr/bin/true` is bind-mounted read-only into the chroot, the
   capability probe reports `targetExists=true`/`targetExecutable=true`, the confined launch fails
   `EPERM` (not `ENOENT`), and the unconfined baseline launches the same executable successfully.
   Compile mode intentionally keeps its existing narrow grant of the pinned compiler child (no
   seccomp filter there); exact limits are recorded below.
3. **Affirmative non-SDK resolution refusal.** The compile helper now refuses non-SDK module
   specifiers before invoking the pinned compiler, with stable code `non_sdk_import` and bounded
   diagnostics `non_sdk_import: <specifier>`. Tests place an otherwise resolvable synthetic
   `@synthetic/fixture` package and a sibling `./local-module.ts` in the private work directory
   (`extraFiles`, test-only request field), so the refusal cannot be explained by missing typings or
   a missing file. Existing builtin/relative tests now assert the same affirmative policy code
   instead of the old incidental `compilation_failed`.
4. **Evidence distinguishes supplied, configured and observed environments.** The helper reports
   its observed `process.env` keys/values (`observedEnvKeys`/`observedEnvValues`/
   `observedEnvTokenPresent`), while the compiler child reports only
   `compilerEnvConfiguredKeys` (what the helper constructs, never an observation of the native
   child). Tests inject synthetic sentinel variables into the launcher and assert they are absent
   from every confined capability/compile/error/stderr output and from the compiler's configured
   key list; the only place the synthetic token is returned is the deliberately unconfined baseline
   read attempt and the synthetic sentinel files themselves before cleanup.

The earlier round 1/2 notes still hold for the synthetic launcher-injection regression and the
macOS startup-synthesized `__CF_USER_TEXT_ENCODING` deletion (from actual `process.env`, not by
filtering reported key lists).

Scope: `packages/core/test/e2e/v2/isolation-probe.test.ts` and
`packages/core/test/e2e/v2/probes/{isolation,helper,fixtures}.ts` plus this record only. These are
E2E-only trial assets, excluded from `npm test` by `packages/core/vitest.config.ts`
(`test/e2e/**`), with no manifest, lockfile, production source, CLI, or SDK change. No v1 database,
token, lock, schedule, task, or real credential was read or written.

## Candidate toolchain and versions

| Component | Version / asset | Source in this probe |
|---|---|---|
| Node.js | `v26.12.1` (macOS arm64 and Linux arm64) | Host Node; Linux rootfs binds the same binary |
| TypeScript | `7.0.2` native compiler (`@typescript/typescript-darwin-arm64@7.0.2`, `@typescript/typescript-linux-arm64@7.0.2`, `lib/tsc` + `lib.*.d.ts`) | Existing dev dependency in `node_modules`; invoked directly with explicit flags, never through `typescript/bin/tsc`'s Node wrapper and never through a project tsconfig |
| Vitest | `5.1.0` | Existing root dev dependency |
| Test SDK | Declaration + runtime fixture in `probes/fixtures.ts` | `workflow`, restricted `z`, typed/scripted `ctx.agent`/`ctx.parallel`/`ctx.gate`; no production SDK exists yet |
| macOS | macOS 27.0.1 (build 26A434), arm64; `/usr/bin/sandbox-exec`, `/usr/bin/env`, `/usr/bin/otool`, `/usr/bin/true` present | Built-in Seatbelt profile; no package install. `/usr/bin/otool` is a trial prerequisite for deriving the narrow linked-library closure; absence fails closed. |
| Linux | Ubuntu 24.04.5 LTS (noble) aarch64, kernel `7.2.12-orbstack-00394-gbecdd6130068` in Orb VM `argos-v2`; `unshare` util-linux 2.39.3; `/usr/bin/python3` 3.12 (stdlib `ctypes`), `chroot`, `mount`, `umount`, `ldd`, `/usr/bin/env`, `/usr/bin/true`, `/bin/sh` | Built-in util-linux/coreutils/glibc/Python 3.12; no package install. Python3 is the trial seccomp-installer wrapper; absence fails closed (`isolation_unavailable`). |
| Protocol | 4-byte big-endian length + UTF-8 JSON frame | Private stdin/stdout pipes; cap 1 MiB |

The probe adds **no runtime or dev dependency**: it uses only Node built-ins, the already-pinned
TypeScript platform compiler asset in `node_modules` (already in the lockfile as an optional platform
package), Vitest, and OS utilities. The Linux mechanism requires unprivileged user namespaces,
seccomp filter support, `/usr/bin/python3` with `ctypes`, `/usr/bin/true`, and the listed utilities;
see **Unsupported hosts and refusals**.

## What was built

`probes/isolation.ts` is the E2E-only runner:

- **macOS containment (`sandbox-exec`, default deny, narrow computed grants)** — the generated
  profile starts with `(version 1)` and `(deny default)` and has no broad read rule and no host-tree
  denylist. It grants only:
  - `process-exec` for `/usr/bin/env`, the real Node binary, and (compile mode only) the pinned
    compiler binary; `process-fork` only in compile mode; `signal` only to self;
  - `file-read-metadata` as exact literal ancestor paths of the granted assets/work/tool/compiler
    paths, symlink paths of Homebrew libraries, literal `/`, plus `(subpath "/private/tmp")` (Node's
    type-stripping/ESM loader probes the system temp path even when `TMPDIR` is unset; metadata only,
    no content read);
  - `file-read*` only for literal `/`, `/usr/bin/env`, the real Node binary, `/usr/bin/true` (the
    benign executable whose existence/mode is probed but whose execution is not granted), the
    pinned OpenSSL config literal when present, `/dev/null`, the per-run work/tool directories, the
    Node install prefix directory, the resolved realpath directory of each transitive Homebrew
    linked library, and (compile mode only) the pinned compiler `lib` directory;
  - `sysctl-read` only with `sysctl-name-prefix "hw."` and `"kern."` (Node's type-stripping/ESM path
    observes hardware and uname sysctls; `security`/`vm`/other namespaces are not granted);
  - `file-write*` only for `/dev/null` and the per-run work directory.
  `process-info*`, `mach-lookup`, `ipc-posix-shm`, global `file-read-metadata`, and global
  `sysctl-read` are not present. Network is denied by default. The command inside the profile is
  `/usr/bin/env -i LANG=C LC_ALL=C TZ=UTC <node> …`, stripping launcher variables before Node.
  macOS can still synthesize `__CF_USER_TEXT_ENCODING` during Node startup; the helper deletes that
  OS-added key from actual `process.env` before reading any frame. Missing `sandbox-exec`, missing
  `/usr/bin/env`, missing `/usr/bin/otool`, an `otool` failure, or a profile refusal fails closed
  (`isolation_unavailable`); there is no unconfined fallback.
- **Linux confinement (`unshare` + minimal chroot + evaluator seccomp)** —
  `unshare --user --map-root-user --mount --net --pid --fork --kill-child=SIGKILL /bin/sh -e -c
  <setup>` creates new user, mount, network and PID namespaces. The setup mounts a 128 MiB tmpfs
  root, read-only binds the Node binary, its `ldd` libraries, `/dev/{null,urandom,zero}`, the helper
  source, a read-only bind of the benign host `/usr/bin/true` at `/usr/bin/true`, and (compile mode
  only) the pinned `tsc` + `lib.*.d.ts` directory; mounts a 16 MiB `noexec` `/work` tmpfs and a
  fresh PID-namespace `/proc`. In eval/capability/hang mode (everything except compile), a minimal
  `/usr/bin/python3` `ctypes` wrapper is started with the same private fd 3, chroots into the root,
  installs `PR_SET_NO_NEW_PRIVS` plus a seccomp BPF filter, and then `execve`s Node. The filter
  allows `clone` with `CLONE_THREAD` (Node worker threads), returns `EPERM` for `clone` without
  `CLONE_THREAD` (and for `fork`/`vfork` on x86_64), and returns `ENOSYS` for `clone3` so glibc falls
  back to the denied `clone`; the initial Python→Node `execve` is allowed (the filter restricts
  process creation, not the already-planned Node exec). After the helper writes `/work/.ready`, the
  launcher lazy-unmounts `/usr/local/bin/node`, remounts the root tmpfs read-only and writes
  `/work/.go`; `/bin/sh` is absent, `/work` is noexec, `/probe` and `/usr/bin/true` are read-only.
  Compile mode keeps the existing narrow compiler-child grant and does **not** install the seccomp
  filter because the trusted helper must spawn the pinned compiler binary. `--kill-child=SIGKILL`
  and the parent process-group kill cover the whole launcher/shell/wrapper/helper tree.
- **Private pipes and descriptor hygiene** — every child is spawned with `stdio` restricted to
  explicit pipes (`["pipe","pipe","pipe"]` on macOS/baseline; `["ignore","pipe","pipe","pipe"]` on
  Linux where fd 3 is the request pipe, closed by the helper after its one frame). The configured
  launcher environment is the three pinned variables; both confined paths clear the launcher
  environment with `env -i` (macOS inside the Seatbelt profile, Linux via `env -i` on the wrapper and
  a freshly constructed Node environment). The helper's *observed* environment is reported as
  `observedEnvKeys`/`observedEnvValues`/`observedEnvTokenPresent`: exactly `LANG`, `LC_ALL`, `TZ`
  with values `C`, `C`, `UTC` (the one known startup-synthesized macOS key is deleted from actual
  `process.env` before any frame is read; reported key lists are not filtered).
- **Bounded input and process watchdog** — frames are rejected before allocation when the declared
  length exceeds 1 MiB (`frame_too_large`); source is capped at 256 KiB, SDK d.ts at 128 KiB, JSON
  input/scripted at 64 KiB, result at 64 KiB, compile timeout 30 s, parent wall watchdog 45 s compile
  / 15 s other modes (overridable in tests), V8 old-space 64 MiB eval/capability and 128 MiB compile.
  Oversized stdout is bounded by the parent; stderr is capped at 64 KiB. The parent kills the
  detached process group with `SIGKILL` on watchdog expiry.
- **Compile helper (`mode=compile`)** — writes only into the fresh per-run work dir: `review.ts`, a
  synthetic `node_modules/@thaodangspace/argos-sdk/{package.json,index.d.ts}` from the request,
  optional test-only `extraFiles` synthetic fixtures (validated relative paths, bounded total size;
  used to prove resolvable non-SDK refusal), and `out/`. Before spawning the compiler it scans the
  source with a bounded lexical tokenizer for `import`/`export … from`/dynamic `import("…")`/
  `require("…")` literal specifiers and refuses any specifier other than
  `@thaodangspace/argos-sdk` with code `non_sdk_import` and bounded diagnostics naming only the
  specifier. It then invokes the pinned `tsc` with explicit flags `--strict --target ES2023 --lib
  ES2023 --module commonjs --moduleResolution bundler --skipLibCheck --noEmitOnError --pretty false
  --extendedDiagnostics --rootDir <work> --outDir <out> <work>/review.ts`, `cwd=<work>`, and a
  freshly constructed exact env `{LANG:"C", LC_ALL:"C", TZ:"UTC"}` (never the helper's
  `process.env`), `stdio: ["ignore","pipe","pipe"]`. No repo tsconfig, plugins, package graph, or
  project module is resolved. Helper tooling is copied to a separate directory so `./helper`
  cannot resolve to it. Returns emitted `review.js` plus parsed compiler memory/time stats and
  `compilerEnvConfiguredKeys` (the exact configured key names, no values; this reports what the
  helper configures for the child, not an observation of the native child's environment). In
  eval/capability mode the compiler asset is neither bound nor readable.
- **Eval helper (`mode=eval`)** — creates a fresh `node:vm` context with `codeGeneration:
  {strings:false, wasm:false}`; runs a hardening script that makes `Date`, `Intl`, `performance`,
  `process`, `require`, `module`, `exports`, `Buffer`, `crypto`, `WebAssembly`, `SharedArrayBuffer`,
  `Atomics`, timers, `fetch`, `WebSocket`, `XMLHttpRequest`, `global`, `self`, `structuredClone`,
  `eval` and `Function` unavailable and replaces `Math.random` with a thrower (`denied:randomness`);
  compiles the artifact with an allow-list `require` accepting only `@thaodangspace/argos-sdk`;
  injects scripted replies as JSON; returns only primitive JSON outcomes from the VM to the host;
  enforces the `vm` script timeout and a host wall budget, rejects non-JSON results, and rejects
  results over 64 KiB (`result_too_large`) rather than truncating them.
- **Capability helper (`mode=capability`)** — attempts host file read, an *outside* sentinel read
  (macOS: `/Library/Caches`, outside the previous denylist; Linux: `tmpdir()` outside the chroot),
  host file write, inherited-fd reads (`/dev/fd/<n>`, `/proc/self/fd/<n>`), `/proc/self/environ`,
  TCP loopback and Unix-domain socket connects, and subprocess spawns (`/bin/sh`, Node,
  `/usr/bin/true`), reporting error codes without returning file contents or environment secrets.
  For each subprocess entry it reports `command`, `targetExists`, and `targetExecutable` (from
  `stat` file type and executable mode bits, avoiding sandbox `access(X_OK)` semantics), plus
  `ok`/`error`. It reports only the observed environment key list, the three selected non-secret
  values, and token *presence* (never the token value). The test asserts the confined benign
  `/usr/bin/true` entry is present (`targetExists=true`, `targetExecutable=true`) but launch is
  denied with `EPERM` (not `ENOENT`), while the baseline launches it and every other subprocess.
- **Hang / async-loop tree kill** — a compiled async microtask loop starves the helper event loop;
  the parent watchdog sends `SIGKILL` to the process group. The test proves the wrapper/shell/helper
  tree is gone via a per-run argv marker in `ps` and `process.kill(pid, 0)`, not just by a response.
- **Unconfined baseline** — `runBaselineProbe` runs the same capability helper with no OS
  confinement once, with a synthetic sentinel environment and sentinel files (including the
  `/Library/Caches` outside sentinel), solely to demonstrate host authority (read/write/socket/
  subprocess allowed, including `/usr/bin/true` and the synthetic token file content) versus the
  confined result (all denied, no sentinel in confined output). It is never used for hostile
  evaluation.

### Comparison of layers (what each prevents)

| Capability | Unconfined baseline | OS confinement alone (capability probe) | Deterministic evaluator (inside OS confinement) |
|---|---|---|---|
| Read synthetic host sentinel file (including `/Library/Caches` outside old denylist on macOS) | Allowed (`readHostFile.ok=true`, `readOutsideFile.ok=true`, token returned) | Denied (`EPERM` on macOS for both; Linux chroot path absent/`EPERM`) | No filesystem API/global (`process`, `require`, `Buffer` unavailable); non-SDK imports refused `non_sdk_import` even when resolvable fixture exists |
| Write host sentinel path | Allowed (file created; test removes it) | Denied (`EPERM` / missing root path; root tmpfs read-only on Linux) | No filesystem API; no writable path exposed except the helper's private frame channel |
| Connect to host TCP loopback / Unix socket | Allowed (both sentinel listeners observed connections) | Denied (no connection observed; `EPERM` on macOS; unreachable/absent in new net namespace/chroot on Linux) | No socket API; `net`/`WebSocket`/`fetch` unavailable |
| Read synthetic token from environment | Allowed (`observedEnvTokenPresent=true`; observed key list contains token name; token value is never returned in env fields) | Token absent; observed environment is exactly `LANG=C`, `LC_ALL=C`, `TZ=UTC`; parent/protected environment not inherited; on Linux `/proc` is PID-namespace-only and returns only own minimal environment length, never contents | `process`/`env` unavailable; hostile probe reports `process=undefined` |
| Spawn `/bin/sh` or Node or existing `/usr/bin/true` | Allowed (all three subprocesses succeed; `/usr/bin/true` has `targetExists/Executable=true`) | Denied (`EPERM` on macOS because no `process-fork`/exec grant; on Linux seccomp returns `EPERM` for process-creating clone/fork/vfork; benign `/usr/bin/true` is present/executable in the chroot, so denial is not `ENOENT`; `/bin/sh` absent and Node path hidden/unmounted as defense in depth) | `child_process` not importable at compile (`non_sdk_import`); runtime has no process/require; native escape still hits OS process-creation denial and denied/removed binaries |
| Inherited parent file descriptor | Not inherited (constructing baseline also gets only 0/1/2) | Denied (`/dev/fd` denied on macOS; no `/dev/fd` and private request fd closed on Linux) | No file descriptor globals; parent writes only the private protocol pipe |
| Wall-clock reads (`Date`, `performance`) | Not tested as allowed (helper trusts own clock for watchdog/metrics) | **Not prevented by either OS mechanism** (the trusted helper still uses `Date.now` for handshake/metrics/limits) | `typeof Date === "undefined"`, `typeof performance === "undefined"`, `Intl` undefined; hostile `Date`/`performance` probes denied |
| Randomness | Not prevented by OS | Not prevented by OS (kernel `getrandom` syscall remains; `/dev/urandom` is bound on Linux only for Node/libuv internals; macOS grants no random device read in the profile) | `Math.random()` throws `denied:randomness`; `crypto`/`WebAssembly` unavailable; code generation from strings disabled |
| `eval` / `Function` / constructor escape | n/a | Not specifically confined by OS beyond process containment | `codeGeneration.strings=false`; hostile `Function` and `[].constructor.constructor` probes both unavailable (`EvalError: Code generation from strings disallowed`) |
| Non-SDK imports / project modules | n/a | n/a (helper tool) | Lexical policy refuses literal `import`/`export from`/`require`/dynamic `import` specifiers before compile (`non_sdk_import`) even for an otherwise resolvable `@synthetic/fixture` package or sibling `./local-module.ts`; runtime `require` allow-list still refuses non-SDK ids (`module_not_allowed`) |
| Malformed module / artifact | n/a | n/a | Malformed source fails compile with bounded diagnostics; malformed compiled artifact returns `malformed_module` without execution |

### Environment and synthetic-token evidence (exact limits)

- **Supplied vs observed**: the parent supplies the launcher environment (`launcherEnv` in the
  injection test: synthetic `__CF_USER_TEXT_ENCODING`, `ARGOS_PROBE_SENTINEL_TOKEN`,
  `ARGOS_PROBE_INJECTED`; baseline injects the synthetic token plus the three pinned variables).
  The helper *observes* its own `process.env` after OS startup (`observedEnvKeys`/
  `observedEnvValues`/`observedEnvTokenPresent`). Tests assert confined observed keys equal the
  three pinned keys and observed values are `C`/`C`/`UTC`, with the synthetic token/marker absent
  from every confined capability output (value, error, stderr), every confined compiler result
  (valid value, malformed-error diagnostics, stderr) and the configured compiler key list.
- **Configured vs observed compiler environment**: the native compiler child cannot report its own
  environment; the helper constructs `{LANG:"C", LC_ALL:"C", TZ:"UTC"}` for it and returns
  `compilerEnvConfiguredKeys`. The test treats that as configured, not observed evidence: it
  asserts the configured key list is exactly the three pinned keys and that no synthetic sentinel
  appears in any compiler value/error/stderr/output frame. Phase 6 can add an explicit observation
  probe or remove the native child ambiguity.
- **Where the synthetic token may appear**: only in the deliberately unconfined baseline's
  `readHostFile.value`/`readOutsideFile.value` (positive control proving host read authority) and
  in the synthetic sentinel files themselves until `afterEach` cleanup. It is never returned from
  the env (only presence/key booleans), never included in confined output/error/stderr, and the
  sentinel files remain unchanged after confined attempts. No real secret is used.

### Exact limits of the OS mechanisms (honest limits)

- The OS mechanisms do **not** deny clock or entropy syscalls to the helper process; those are
  denied to untrusted JavaScript by the hardened evaluator context. The helper's own trusted
  watchdog/metrics use the real clock. A native Node/VM escape could reach clock/random syscalls
  inside the confined helper even though it still cannot read host files, use the host network,
  create subprocesses under the evaluator seccomp filter, or read the parent environment.
- macOS profile grants are computed for the actual installed Node/Homebrew closure and include
  `file-read-metadata (subpath "/private/tmp")` and `sysctl-read` only for `hw.`/`kern.` prefixes
  because Node 26's type stripping/ESM loader fails closed (aborts) without them when `TMPDIR` is
  unset and the environment is cleared; these are metadata/hardware/kernel-name grants, not file
  content reads. `/private/tmp` sentinel file content remains denied (`EPERM`, tested), and the
  `/Library/Caches` sentinel is denied with no grant at all. Literal `/` is granted `file-read*`
  because dyld/Node probe the root path; no subpath tree read is granted. The profile still depends
  on deprecated `sandbox-exec`/Seatbelt; if the primitive, `otool`, or grants fail, it refuses
  `isolation_unavailable` rather than running unconfined.
- Linux seccomp filter blocks process creation (`clone` without `CLONE_THREAD`, x86_64
  `fork`/`vfork`; `clone3` returns `ENOSYS` so glibc falls back to the blocked `clone`), but
  deliberately permits the `execve` syscall itself for the Python→Node transition, so a native
  in-process `execve` replacement is not blocked by this filter (it does not create a second
  process; untrusted JS has no such API). Only aarch64 was empirically tested; x86_64 syscall
  numbers are implemented but unproven. Compile mode has no seccomp filter because the trusted
  helper must spawn the pinned compiler; its only allowed child is the pinned compiler binary.
  Local socket creation inside the new network namespace is not blocked by the kernel; the host
  network/loopback and host sockets are unreachable, and the evaluator exposes no socket API. The
  shared dynamic loader (`/lib/ld-linux-*.so.*`) remains on the read-only bind; a future native
  exploit is Phase 4/17 work, not proven here.
- Non-SDK import refusal is a bounded lexical scanner, not a full TypeScript AST/type-checked
  policy: it handles comments, strings, templates with nested braces, static `import`/`export
  from`, literal dynamic `import("…")`, and literal `require("…")`; computed/dynamic specifiers are
  still denied at runtime by the evaluator's `__require` allow-list, and Phase 5/6 must replace the
  compiler-side scanner with real AST validation. `extraFiles` exists only in the E2E probe request
  to place resolvable synthetic fixtures; it is not a production validator feature.
- Linux currently uses namespaces + minimal root + Node runtime hardening + seccomp process-creation
  filter; it is not a full syscall allow-list/seccomp sandbox. `TMPDIR`/filesystem-presentation
  differences remain environment-dependent. The `python3` wrapper is trial-only; a production
  helper should compile/embed the restriction without requiring Python (Phase 6/17).

## Deterministic evaluation semantics

- Environment pinned to `LANG=C`, `LC_ALL=C`, `TZ=UTC` for helper and compiler; the launcher
  configures only those three variables and clears the environment with `env -i` before the helper
  starts. The helper observes its actual `process.env` after deleting the one macOS
  startup-synthesized key (`__CF_USER_TEXT_ENCODING`); the compiler child gets a fresh exact
  three-key env (`compilerEnvConfiguredKeys` reports the configured key names, not an observation),
  and tests assert both key lists/values and absence of injected sentinels.
- No project resolution: explicit compiler flags and files; fresh work dir contains only the
  synthetic source, synthetic SDK package declaration, optional test-only synthetic fixture files,
  and output directory; no `tsconfig.json`, no plugins, no repository modules; compiler platform
  `lib` comes from the pinned package. Non-SDK literal imports are refused `non_sdk_import` before
  the compiler runs.
- Evaluator context removes clock, randomness, locale/timezone (`Intl`), timers, network,
  process, require/module, buffers, crypto, WebAssembly, `eval`/`Function`, and allows code
  generation only for the already-compiled artifact through `vm.Script` (strings/wasm code
  generation disabled). Scripted replies are injected as finite JSON; promise execution order is
  deterministic for the scripted workflow; only JSON crosses back to the host.
- Protocol and limits: bounded length-prefixed JSON (1 MiB frame), bounded source/SDK/input/result,
  bounded stdout/stderr, typed refusal codes, private pipes, one request per helper process.

## Measured observations (final runs, 2026-12-23)

Measurements are warm host caches but cold helper processes (each probe spawns a fresh confined
process). macOS metrics are from the final verbose E2E run; Linux metrics are from the final Orb
exact-command run. CPU is the helper Node process's `userCPUTime`/`systemCPUTime` via `getrusage`;
peak memory is `maxRSS` from the helper process (Node wrapper; compiler child memory is separately
reported by the compiler's own diagnostics and not included in the wrapper's `maxRSS`). Frame sizes
are JSON payload bytes and payload + 4-byte header. Values are environment-dependent; the tests
assert only generous ceilings (compile `< 30 s`, eval `< 10 s`, RSS `< 512 MiB`, kills `< 6 s`) and
record actual values.

| Measurement | macOS 27.0.1 arm64 | Ubuntu 24.04.5 aarch64 (Orb `argos-v2`) |
|---|---|---|
| Compile §2 example: wall (spawn → frame) | 155 ms | 93 ms |
| Compile helper CPU (user / system) | 148.1 / 14.9 ms | 58.5 / 8.4 ms |
| Compile helper peak RSS (`maxRSS`) | 82,345,984 B (~78.5 MiB) | 86,208,512 B (~82.2 MiB) |
| Compiler internal report (files / lines / memory / total time) | 63 / 11,690 / 7,040 K / 0.006 s | 63 / 11,690 / 6,968 K / 0.012 s |
| Compile request payload / frame bytes | 2,183 / 2,187 B | 2,183 / 2,187 B |
| Compile response payload / frame bytes | 1,478 / 1,482 B | 1,476 / 1,480 B |
| Eval §2 example (blocked path): wall | 138 ms | 75 ms |
| Eval helper CPU (user / system) | 146.3 / 14.9 ms | 63.5 / 7.8 ms |
| Eval helper peak RSS (`maxRSS`) | 82,329,600 B (~78.5 MiB) | 83,976,192 B (~80.1 MiB) |
| Eval heap used at response | 9,418,184 B | 9,392,424 B |
| Eval request payload / frame bytes | 5,073 / 5,077 B | 5,073 / 5,077 B |
| Eval response payload / frame bytes | 422 / 426 B | 419 / 423 B |
| Confined capability probe wall / response frame | 140 ms / 1,017 B | 84 ms / 1,003 B |
| Sync infinite loop (`timeoutMs=400`) wall / code | 542 ms / `evaluation_timeout` | 475 ms / `evaluation_timeout` |
| Allocation pressure wall / outcome | 178 ms / `helper_exited` (V8 heap exhausted) | 106 ms / `helper_exited` (V8 heap exhausted) |
| Oversized result wall / code | 143 ms / `result_too_large` | 76 ms / `result_too_large` |
| Async microtask loop parent kill: wall / signal | 1,505 ms / `SIGKILL` (`probe_timeout`) | 1,503 ms / `SIGKILL` (`probe_timeout`) |
| Healthy §2 control immediately after failures | 140 ms, `result=accept` | 73 ms, `result=accept` |

### Refusals and bounded failures exercised

| Case | Expected / observed code | Notes |
|---|---|---|
| Malformed TypeScript module | `compilation_failed` with bounded `diagnostics` (`error TS…`), no emitted artifact | Compile helper exits its per-process frame path; no fallback parse |
| Non-SDK builtin import (`node:fs`) | `non_sdk_import` (diagnostics contain `node:fs`) | Affirmative lexical refusal before compiler resolution; no fallback |
| Project-relative import (`./helper`) | `non_sdk_import` (diagnostics contain `./helper`) | Same policy; helper tooling is outside compiler work dir |
| Synthetic resolvable package import (`@synthetic/fixture`, package.json + index.d.ts + index.js supplied in work dir) | `non_sdk_import` (diagnostics contain `@synthetic/fixture`; no `Cannot find module`/TS2307/TS2591) | Proves refusal is not missing typings/module |
| Synthetic resolvable sibling import (`./local-module`, sibling `.ts` supplied in work dir) | `non_sdk_import` (diagnostics contain `./local-module`; no missing-module/typings) | Same; resolvable fixture |
| Source > 256 KiB | `source_too_large` | Frame still under 1 MiB; rejected before compile |
| Malformed compiled artifact (`function (`) | `malformed_module` | Eval rejects before execution |
| Request frame declaring > 1 MiB | `frame_too_large`, compact response (< 1 KiB) | Header rejected without buffering payload |
| Result > 64 KiB | `result_too_large`, compact response | Never silently truncated |
| Synchronous infinite loop | `evaluation_timeout` | `vm` timeout budget |
| Async microtask loop | Parent `probe_timeout` + `SIGKILL` | Event loop starved; group/marker/pid proven gone |
| Allocation pressure | V8 heap abort (`helper_exited`) within bound | 64 MiB old-space; no leaked child; control succeeds |
| Synthetic token/launcher injection | Confined observed env exactly 3 keys; no token/marker in confined value/error/stderr/compile diagnostics | Baseline sees token file read and env key presence; token value never from env |
| macOS outside sentinel read (`/Library/Caches`, outside old denylist) | Denied `EPERM` confined; baseline reads token; file unchanged | Replaces old broad read + denylist model |
| Benign existing `/usr/bin/true` launch | Confined `EPERM` with `targetExists=true`, `targetExecutable=true`; baseline `ok=true` | Linux seccomp blocks process creation; macOS no process-fork/exec grant; not `ENOENT` |
| Missing isolation primitive (`sandbox-exec`/`unshare` override) | `isolation_unavailable` before spawn (zero frame/pid) | No unconfined fallback; sentinel untouched |
| Unsupported platform (`win32` override / non-host platform) | `unsupported_platform` before spawn | Linux/macOS only |
| Missing pinned compiler asset / unexecutable Node / missing Linux utilities, `python3`, `/usr/bin/true`, `otool` | `isolation_unavailable` | Fail closed |

## Unsupported hosts and prerequisites

- **Windows** is unsupported and explicitly refused (`unsupported_platform`).
- **macOS** requires `/usr/bin/sandbox-exec`, `/usr/bin/env`, `/usr/bin/otool`, and `/usr/bin/true`;
  absence or a profile/asset-inspection refusal yields `isolation_unavailable`. Tested on macOS
  27.0.1 arm64 only; other macOS versions/architectures have not been proven (x64/other
  `@typescript/typescript-darwin-*` packages may be needed; the `otool` dependency closure is
  computed at runtime).
- **Linux** requires unprivileged user namespaces and `/usr/bin/unshare`, `/bin/sh`, `/usr/bin/env`,
  `/usr/sbin/chroot`, `/usr/bin/mount`, `/usr/bin/umount`, `/usr/bin/mkdir`, `/usr/bin/touch`,
  `/usr/bin/cp`, `/usr/bin/sleep`, `/usr/bin/ldd`, `/usr/bin/python3` (3.12 stdlib `ctypes`),
  `/usr/bin/true`, `/proc` mountability inside the new PID namespace, and seccomp filter support.
  Hosts with user namespaces disabled, missing tools/Python/true, or a different glibc library
  layout fail closed (not silently unconfined). Tested on Ubuntu 24.04.5 aarch64 in Orb `argos-v2`;
  other distributions/architectures and static/different Node builds are not proven.
- **Node**: tested on Node 26.12.1 (native type stripping lets the probe helper run as `.ts`
  directly). The production Node floor remains `>=22.19.0` per plan; Phase 6 must ship a compiled
  helper asset or explicitly require/verify the runtime behavior rather than assume this probe's
  type-stripping launch.
- **TypeScript**: `7.0.2` platform binary is required in the platform's optional package (already in
  lockfile); module resolution uses `--module commonjs --moduleResolution bundler` because TS 7
  removed `node10`. The compiler reads its own `lib.*.d.ts` from the platform package; no other
  compiler assets are bound.
- **Trial tooling**: no npm package was added; `packages/core/test/e2e/v2/**` is outside the
  production graph. The Linux probe relies on distro util-linux/coreutils/glibc/Python 3.12 present
  in the baseline VM; the macOS probe relies on built-in `/usr/bin/sandbox-exec`, `/usr/bin/env`,
  `/usr/bin/otool`, and `/usr/bin/true`.

## Reproducible setup and verification commands

Host prerequisites: clean checkout at `99697c2` on `feat/argos-v2` with `npm ci` (probe adds no
dependencies). Linux VM baseline was provisioned with a `git archive` of the baseline and `npm ci`
in `/home/dt/argos`; never run `npm ci` in the Orb host-mount view.

macOS host:

```sh
cd /Users/dt/code/github.com/argos
shasum -a 256 docs/argos-v2.md
# 9de6ab8a6db713d044bb5051aed597d649ff5c909debdb1653b14e7234fef14e
npm test
npm run typecheck
npm run build
npx vitest run --config vitest.e2e.config.ts packages/core/test/e2e/v2/isolation-probe.test.ts
```

Linux (`argos-v2` Orb VM; copy only probe files, build, then run):

```sh
cd /Users/dt/code/github.com/argos
tar cf - packages/core/test/e2e/v2 | orb -m argos-v2 bash -ec 'cd ~/argos; tar xf -; npm run build && npx vitest run --config vitest.e2e.config.ts packages/core/test/e2e/v2/isolation-probe.test.ts'
```

### Results (2026-12-23, round 3 final)

- Test-first check before implementation: targeted macOS E2E run had **4 failed / 4 passed** (new
  observed-env field, configured-compiler-env field, and affirmative `non_sdk_import` expectations
  failed against the old probe); after implementation all 8 pass on both hosts.
- Spec SHA-256 matched. `git status --short` scope: only `packages/core/test/e2e/v2/**` and
  `docs/v2-feasibility.md` (no manifest, lockfile, v1 source, script, or spec changes).
- Host macOS `npm test`: build succeeded; **161 test files / 1,820 tests passed**.
- Host macOS `npm run typecheck`: build + test typecheck for all workspaces succeeded; `svelte-check`
  0 errors/0 warnings.
- macOS E2E: `npx vitest run --config vitest.e2e.config.ts
  packages/core/test/e2e/v2/isolation-probe.test.ts` — **1 file / 8 tests passed** (~8.9 s),
  run without a synthetic host `__CF_USER_TEXT_ENCODING`; also passed in the launcher-injection
  regression with injected token/marker, and the outside sentinel was denied in `/Library/Caches`.
- Linux E2E with `npm run build` in Orb VM using the exact tar command above: build succeeded,
  **1 file / 8 tests passed** (~4.3 s), including Linux seccomp denial of the bound `/usr/bin/true`
  (`EPERM`, target exists/executable) and the baseline success control.

## What later phases need to know / open risks

1. **Phase 2/3** can reuse the frame protocol, helper confinement patterns, and
   `probes/isolation.ts` runner as test-only infrastructure (not production imports). Phase 1's
   evaluator is scripted and deterministic only for the scripted test SDK; it does not implement
   replay journals, capture copying, durable waits, or policy enforcement.
2. **Phase 4 limits** should start from these test inputs and scale them with measured headroom:
   source 256 KiB, per-JSON-value/input 64 KiB, frame 1 MiB, result 64 KiB, eval time budget 1 s
   (VM) + parent wall watchdog 15 s, compile timeout 30 s, heap 64 MiB eval / 128 MiB compile, helper
   peak RSS measured ~78.5–82 MiB (so the proposed 256 MiB helper ceiling has ~3× headroom). Add
   OS-level CPU/rlimit/cgroup accounting for the helper **and** compiler child, and decide whether
   64 MiB eval/128 MiB compile are final inputs.
3. **Toolchain decision to approve** before Phase 5: macOS `sandbox-exec` is present/tested here but
   deprecated — decide whether to accept it with fail-closed absence handling and its narrow
   `otool`-derived grants (including metadata `/private/tmp`, `hw.`/`kern.` sysctl prefixes) or
   select a different mechanism. Linux needs unprivileged user namespaces, distro utilities, and a
   trial `python3`/`ctypes` seccomp wrapper with no full syscall allow-list; decide whether to embed
   a compiled restriction helper instead. Node helper direct `.ts` execution is a probe convenience;
   production should use a compiled helper asset.
4. **Security caveats**: OS confinement does not itself deny clock/random syscalls (the hardened VM
   context does for untrusted JS); `/proc` is needed inside the Linux PID namespace for the native
   TypeScript binary; compiler mode intentionally allows the pinned compiler binary as a child
   (and has no seccomp process-creation filter), and the Linux shared dynamic loader remains
   executable in the read-only root. Linux seccomp blocks process creation but allows the initial
   `execve` transition (and `CLONE_THREAD` for Node worker threads), and the x86_64 path is
   implemented but not empirically tested. The non-SDK import check is a lexical probe guard, not
   AST validation; Phase 5/6/17 should harden exec/import handling and measure native-escape risk.
5. **Author API**: the §2 example compiled unmodified against the fixture SDK with `z.object`,
   `z.string`, `z.boolean`, `z.array(...).max(...)`, `workflow`, `ctx.agent`,
   `ctx.parallel({concurrency})`, and `ctx.gate`; the scripted runtime preserved input order and
   enforced concurrency ≤ 3. No production SDK/contract decisions are locked by this probe.
6. **No secrets / no v1**: all sentinel values are synthetic (`synthetic-token-…`), temp directories
   and `/Library/Caches` outside sentinel are cleaned, no v1 state is read, and the helper never
   injects a token into argv, frames, or diagnostics. The baseline comparison is test-only and must
   never be promoted to production.

## Argos v2 Phase 2 feasibility record — atomic task and history commits

Date: 2026-12-23
Status: **evidence complete on macOS and Linux (targeted E2E); Phase 2 remains open in the plan pending approval.**
Baseline: `714c34b` (Phase 1) on `main`; approved spec SHA-256
`9de6ab8a6db713d044bb5051aed597d649ff5c909debdb1653b14e7234fef14e` verified before implementation.

Scope: created only `packages/core/test/e2e/v2/transaction-probe.test.ts`,
`packages/core/test/e2e/v2/probes/transaction-host.ts`, and
`packages/core/test/e2e/v2/probes/barrier.ts`; modified only this record. No production source, manifest,
lockfile, dependency, CLI, SDK, v1 state or later-phase change was made. All SQLite files, temporary homes,
owner processes and fixtures are isolated under the OS temp directory and cleaned up after each test.

### Public pi-durable 1.7.0 surface traced and used (no private imports)

- `Harness.open(storage, { models, registry, now, onReport }, context)` over
  `openNodeSqliteStorage(path)`; `Harness.root(context)`, `commit(tx => ...)`,
  `snapshot(family, key, context)`, `getTask(id, context)`, `waitForTask(id, context)`,
  `observeCommits({ advance, end })`, `resume()`, `close(context)`.
- `Tx`: `doc(family, key, seed)`, `createTask(definition, input, options)` (conversation-owned root
  with `conversationId`; task-owned child with `ownership: { kind: "task", taskId }`), `task(id)`,
  `scanTasks(query, limit, cursor)`.
- `defineTask<I, S, R>` (`name`, `version`, `initial`, `phases`, `abort`) with
  `runtime.commit(callback, context)` returning a `NextTaskState` (`running` checkpoint, `waiting`
  with `on`/`policy: "allSettled"`/checkpoint, or `terminal` outcome), `runtime.outcomes(ids, context)`,
  and `defineDocFamily<T, I>` (`kind`, `version`, `family: true`, `scope: "session"`, `initial(seed)`,
  `checkpointWhen: () => true`). No public fields or defaults were changed.
- Observed task-state constraint: SQLite allows `pending | running | waiting | sleeping | completing |
  terminal`; `failed` is an outcome status, not a task state. A committed `running` checkpoint whose
  phase is the next phase may still be stored as `pending` when the scheduler has not started that
  phase yet (observed on the settlement-after reopen). The probe does not import the reference v1
  `#commitRun`; it mirrors its public grouping pattern (re-check idempotency inside the creation commit,
  create the conversation-owned task, write documents and receipt together).

### Native nested-call replay comparison (public surface, tested)

The probe drives two model-issued `pi.tool` parent tasks through public `ToolTask`/`AssistantEntry`,
each making two nested calls (`api.executeTool()`): one with explicit caller-local key `branch:0` and
one with the default order key `1`. Both parent tasks use the same keys without conflict. Observed:

- 2 conversation-owned parent tasks, 4 nested child tasks owned by their parent; child input carries
  `parent`, `parentCallId`, `key` (`branch:0` / `1`), and `call` (`call.id = <parentCallId>/<key>`,
  name and arguments). It carries no `runId`, `branchPath`, `ordinal`, or argument digest: identity is
  caller-task-local and the default key is invocation call order (VM call order in the codemode
  design documented by installed `pi-codemode`/`pi-durable/codemode` 1.7.0), not a run-wide stable
  identity.
- `NestedCallDoc` (public token) is kind `pi.tool.nested-call`, task-scoped under the caller task.
  Creation groups child task + caller nested-call document in one commit and child settlement groups
  child terminal + caller result/update in one commit (both observed in commit publications), so the
  native nested call is atomic to its caller document. Its result lives only in that caller
  task-scoped document, which retires when the caller task ends (snapshot is `undefined` after parent
  terminal and after reopen). The parent task result keeps only its model receipt (`entryId`), not the
  nested results; it has no run-level effect history, budget reservation, cancellation fence,
  checkpoint cursor, or request receipt. The installed codemode description documents a separate
  `pi.codemode.journal` with per-result and acknowledged-count commits on top of nested call tasks.
- Gap: native nested-call replay alone cannot satisfy the required identity and transaction groups.
  The public API **can** satisfy them when Argos owns an effect document written in the same
  pi-durable commits (below), with pi-durable still owning root/child tasks, child waits and wakeups.
  No parallel journal is run beside that document.

### Selected authoritative history and tasks

One session-scoped effect family `argos.v2.probe.effects` keyed by `runId` (complete value,
`checkpointWhen: () => true`) is the single authoritative history and projection: events with a
monotonic `cursor`, append-only `intents`, projected `operations`, atomic `reservations`
(`operations`/`workers`/`attempts`/`activeWorkers`), one `result` (success value or stable failure),
status and cancellation `fence`. A second family `argos.v2.probe.receipts` keyed by `requestId` is
admission idempotency only. The root task is conversation-owned; the child task is owned by the root
task (`ownership: { kind: "task", taskId: root }`). The root parks with
`{ status: "waiting", on: [childTaskId], policy: "allSettled", checkpoint }` and resumes through
`runtime.outcomes([childTaskId])`; pi-durable owns all child waits, wakeups, recovery scheduling and
terminal task receipts. No other history or journal document is written (the commit observer test
asserts the only document kinds in the workflow commits are the effects and receipts families).

### Transaction groups proved

1. **Admission — run effect document + conversation-owned root task + receipt.** One commit writes
   the root task, `argos.v2.probe.effects` (status `admitted`, cursor 1, event `run_admitted`) and
   the `argos.v2.probe.receipts` record. Repeating the same request/payload returns the same
   `{runId, rootTaskId}` with `created: false` and adds no task/receipt/event; two concurrent
   admissions serialize to one run (`[created: true, false]`); a changed payload is
   `{ code: "request_conflict" }` and writes nothing. Injecting an exception inside the commit rolls
   back all three; after file-backed reopen there are 0 tasks, 0 receipts, no effect document and 0
   events, and a subsequent admission succeeds exactly once.
2. **Dispatch — intent + reservation + child + projection + checkpoint + event cursor.** One commit
   creates the owned child task, appends the intent and projected operation (`intended`), increments
   reservations once (`operations/workers/attempts/activeWorkers` 1), appends event `dispatch_intent`
   cursor 2, and stores the root waiting state with checkpoint `{ phase: "settle", cursor: 2,
   childTaskId }` on the child. The commit re-checks the cancellation fence inside the transaction.
   With the dispatch paused at a named barrier before its commit, a concurrent fence commit marks
   the run cancelled; the dispatch then returns a terminal `aborted` outcome and writes no child,
   intent, reservation or dispatch event (after reopen: 1 root task, 0 children, 0 intents,
   reservations all 0, events only `run_admitted` and `run_cancelled`). Injecting an exception inside
   the dispatch commit leaves only the admission state (1 root task, 0 children, 0 intents, zero
   reservations, 1 event/cursor 1); the retry commits once and the reopened run has exactly 2 tasks,
   1 intent, 1 reservation set and 3 events.
3. **Settlement — child result or stable failure + projection + result + checkpoint + event cursor.**
   After pi-durable wakes the waiting root and `runtime.outcomes()` returns the child terminal outcome,
   one commit writes the success value or stable failure (`code`/`message`) to the effect document
   result, settles/fails the operation projection, decrements `activeWorkers` once, appends the
   `settlement` event (cursor 3), and stores the root checkpoint `{ phase: "done", cursor: 3 }`.
   The child terminal task already exists before this commit, but the effect document still has no
   result/operation settlement (`result: null`, operation `intended`, `activeWorkers: 1`, 2 events,
   cursor 2) — no provisional result is visible. Injecting an exception inside the settlement commit
   rolls back all of those writes; the retry commits once and after reopen the counts are exactly 2
   tasks, 1 intent, 1 reserve, 3 events with cursors 1–3, `activeWorkers: 0`, and one result.
   Both success and stable-failure variants were exercised for group commits, exception injection
   and SIGKILL boundaries. The later `done` phase commits only the root terminal outcome from the
   already-committed result; it does not add events or results.

### SIGKILL at named barriers and file-backed reopen counts

The owner is a separate Node process over the file-backed SQLite store. Named IPC barriers (no
delays) pause it immediately before or after each commit; the parent sends `SIGKILL`, waits for the
exit, reopens the same home, counts before resuming, then resumes and reopens once more. All 12
runs (6 boundaries × success/failure) ended with the same final counts: **2 tasks** (1 root
conversation-owned, 1 child owned by the root), **1 receipt**, **1 intent**, **1 reservation set**
(`operations: 1, workers: 1, attempts: 1, activeWorkers: 0`), **3 events** with cursors `[1,2,3]`,
one result/failure, no live tasks, no orphan child (`owner !== rootTaskId` = 0), no child without
intent, no intent without child, and no duplicate task/intent/reservation/event.

| Boundary | State after reopen before resume | After resume/reopen |
|---|---|---|
| before admission commit | 0 tasks, 0 receipts, no effect doc, 0 events | one admission then one settlement |
| after admission commit | 1 root task `pending`, 1 receipt, 1 event (`run_admitted`, cursor 1), 0 intents, zero reservations, no result | one settlement (no duplicate task/receipt/event) |
| before dispatch commit | 1 root task, 0 children, 1 receipt, 1 event (cursor 1), 0 intents, zero reservations, no result | one dispatch + one settlement |
| after dispatch commit | 2 tasks, 1 receipt, 2 events (cursors 1–2), 1 intent, reservations `1/1/1/1`, operation `intended`, result null, root waiting on child | one settlement |
| before settlement commit | 2 tasks, 2 events (cursors 1–2), 1 intent, `activeWorkers: 1`, child terminal result/failure exists, effect result null, operation `intended` | one settlement with result/failure |
| after settlement commit | 2 tasks, 3 events (cursors 1–3), 1 intent, result present once, operation settled/failed, `activeWorkers: 0`, root checkpoint phase `done` cursor 3 not yet terminal | root `done` commits terminal; no new event/result |

The native nested-call comparison produced 2 parent + 4 nested tasks across 25 observed commits;
after clean reopen all 6 `pi.tool` tasks remain and the caller task documents are retired.

### Commands, OS and Node results

macOS 27.0.1 (build 26A434), arm64, Node v26.12.1:

```sh
shasum -a 256 docs/argos-v2.md
# 9de6ab8a6db713d044bb5051aed597d649ff5c909debdb1653b14e7234fef14e
npm test                    # build ok; 161 test files / 1,820 tests passed (14.52 s)
npm run typecheck           # tsc -b + all test graphs; svelte-check 0 errors / 0 warnings
npx vitest run --config vitest.e2e.config.ts packages/core/test/e2e/v2/transaction-probe.test.ts
# first run (failing test-first before probes existed): failed suite, module ./probes/barrier.js missing
# final: 1 file / 20 tests passed (~2.1 s)
git status --short          # only the three new E2E files and docs/v2-feasibility.md (untracked/modified, nothing staged)
```

Ubuntu 24.04.5 LTS aarch64, kernel `7.2.12-orbstack-00394-gbecdd6130068`, Orb VM `argos-v2`,
Node v26.12.1:

```sh
# new probe files copied with tar into ~/argos
npx vitest run --config vitest.e2e.config.ts packages/core/test/e2e/v2/transaction-probe.test.ts
# 1 file / 20 tests passed (~1.2 s)
npm run typecheck           # passed; svelte-check 0 errors / 0 warnings
npm test                    # 160 of 161 files passed; 3 pre-existing failures in
                            # packages/core/test/durable/scripts.test.ts (waitForReal timeouts in the
                            # Orb baseline; E2E probe files are excluded from `npm test` and are unrelated)
```

Deviations: the Linux Orb baseline's `npm test` has three unrelated `test/durable/scripts.test.ts`
timeouts (its baseline environment; not caused by this scope, which only adds E2E-excluded files);
the Phase 2 E2E target and typecheck pass on both hosts. `git status --short` after this record lists
only `docs/v2-feasibility.md` plus the three new E2E files. No staging, commit, amend, push, branch
switch, stash or delegation was performed.

**Verification update (2026-12-23):** Phase 2 is verified at commit `4914031` (2026-12-23) on both
supported hosts. An independent Linux rerun of the full project checks passed: `npm test` **1,820
tests passed** (161 files), `npm run typecheck` passed (including `svelte-check`), and the Phase 2
transaction probe passed **20/20** E2E tests. This supersedes the earlier Orb baseline note about
three unrelated `test/durable/scripts.test.ts` timeouts above.

### Public API observations and gaps carried forward

- Stable identity for Phase 3 must remain `(runId, branchPath, ordinal)` with a canonical argument
  and schema digest; do not adopt the native nested-call caller-local key or VM call order.
- The public API meets all three transaction groups only with the Argos effect document inside
  pi-durable commits. Keep one authoritative history; do not run the codemode journal beside it.
- The effect document here is unbounded and session-scoped for clarity; Phase 9/17 must bound
  replay history and operator events separately, enforce digest/schema/argument comparison and
  reject oversized values without truncation.
- Cancellation fencing must be re-checked inside every dispatch commit (proved here for a paused
  dispatch across a concurrent fence commit). Settlement must stay idempotent by operation key and
  free worker capacity once only.
- A thrown commit callback aborts every staged write; if uncaught, pi-durable faults the task. The
  probe's injected-fault retry demonstrates rollback + retry; production should define whether a
  transient commit failure parks/retries the root or surfaces a stable suspension reason, and must
  reconcile any reservation left active if a root task faults before settlement.
- `TaskState.status` never takes `"failed"`; that is only an outcome status. A `running` checkpoint
  returned from a commit can be stored as `pending` before the next phase starts.
- No secrets, real credentials, v1 state or external executor were used. The owner child is spawned
  without a shell, with a minimal environment (no `ARGOS_*` variables), ignored stdin, private
  stdout/stderr capture and an IPC channel carrying only barrier names/release messages; every
  child is killed/closed and every temp home removed in `afterEach`.

## Argos v2 Phase 3 feasibility record — deterministic TypeScript replay

Date: 2026-12-23
Status: **verified at `0769125` (2026-12-23) on macOS and Linux; Phase 3 remains open in the plan pending approval.**
Baseline: `4914031` (Phase 2) on the clean execution checkout; approved spec SHA-256
`9de6ab8a6db713d044bb5051aed597d649ff5c909debdb1653b14e7234fef14e` matched before implementation.

Scope: created only `packages/core/test/e2e/v2/replay-probe.test.ts`,
`packages/core/test/e2e/v2/probes/replay.ts`, and
`packages/core/test/e2e/v2/probes/branch-cases.ts`; modified only this record. No production source,
manifest, lockfile, dependency, CLI, SDK, v1 state, external executor, or later-phase change was made.
Every run uses an isolated temp home (`0700`), a fresh SQLite store and an independent JSON launch
ledger; every owner/helper process and temporary home is cleaned up in `afterEach`. No secrets or
credentials are used.

**Verification update (2026-12-23):** Phase 3 is verified at commit `0769125` (2026-12-23) on both supported hosts. On macOS 27.0.1 arm64 and Ubuntu 24.04.5 aarch64 (Orb `argos-v2`), Node v26.12.1, the full v2 E2E directory passed 5 files / 50 tests (including the 8/8 replay probe, the 20/20 transaction probe and the 8/8 isolation probe); `npm test` passed 1,820 tests on macOS, and `npm run typecheck` passed on both. The replay probe's targeted 8/8 result is unchanged.

### What was proved

- **Identity and canonicalization.** Every SDK operation is identified by
  `(runId, branchPath, localOrdinal)`, key `"<runId>:<branchPath>:<ordinal>"` with root branch path
  `""` and nested branch paths extended as `<owningParallelOrdinal>.<inputIndex>` (for example
  `1.0` and `1.0/0.1`). Canonical JSON covers kind-specific arguments, ordered parallel inputs and
  effective concurrency, copied immutable captures/items, and the serialized schema descriptor.
  Stored history records include `argDigest`, `schemaDigest`, `branchCount`, `concurrency`, status,
  result or stable failure, attempts and launch ids. Wall time, VM call order and promise completion
  order are never identity.
- **Frozen-byte evaluator per durable wait.** The admitted effect document stores the compiled
  artifact, the replay runtime source and the parsed input. At every evaluation the host discards the
  previous evaluator and spawns a new OS-confined Phase 1 helper (`runIsolatedProbe("eval", ...)`)
  from those frozen bytes. The evaluator replays committed history: settled successes return cloned
  values, failed operations raise the same typed `WorkflowOperationError` (catchable only by workflow
  logic, replayed with the same code/message), pending slots rejoin without a new command, and new
  operations report a blocked frontier. A fatal policy or mismatch outcome is written directly to the
  helper outcome channel without throwing into workflow code, so `try/catch` cannot intercept it.
- **Durable waits and one authoritative history.** One session-scoped effect family
  `argos.v2.replay.effects` holds history, reservations, events and the terminal outcome. The
  pi-durable root task parks with `status: "waiting"`, `policy: "allSettled"` and owns each operation's
  child task; the root resumes through `runtime.outcomes()`. Dispatch commits intent + child task +
  reservation + history entry + event together after the host independently re-canonicalizes and
  validates shape, kind, schema, digest, identity and branch ancestry. Settlement commits the child
  result or stable failure + reservation release + event before the next replay can observe it. A
  confirmed failed attempt may create a fresh child task with a new stable launch id
  (`<key>#<attempt>`, default `maxAttempts: 2`, script-configurable) without changing operation
  identity.
- **Rejoin pending and reverse completion.** The root waits on one pending child selected by frozen
  `settlementOrder`; after each settlement it re-creates the evaluator from frozen bytes, which
  reports a blocked frontier with zero commands and the still-pending operation keys ("rejoin
  pending") before parking on the next child. On interruption the owner process is SIGKILLed at the
  named `after-dispatch` IPC barrier before any branch terminal commit; the reopened host then
  settles branches in reverse order across named before/after-commit barriers. The launch ledger is
  an independent file outside SQLite keyed by stable launch id, so a lost reply/crash cannot count a
  duplicate launch.
- **Mismatch and policy detection.** Runtime checks kind, output schema, arguments, branch count,
  missing/unconsumed branch history at each branch boundary, and unconsumed history at return;
  each produces an explicit `nondeterministic_workflow` reason (`kind`, `output_schema`, `argument`,
  `branch_count`, `branch_history`, `return`). A mismatch in one parallel branch after another branch
  already discovered a new command suppresses that command too (zero launches). Source policy
  validation rejects shared mutation (`shared_mutation`), unsupported closures
  (`unsupported_closure`), direct async APIs (`direct_async_api`) and native races (`native_race`);
  runtime policy rejects floating promises and denied roles (`policy_violation` causes
  `floating_promise` / `role_denied`), and both policy and mismatch outcomes are uncatchable.
- **Fixtures exercised.** The §2 review example with the `goal` capture and gate; nested 2×2
  fan-out; empty fan-out (`[]`, zero reviewer workers); caught typed failure followed by retry;
  host attempt retry (attempt 1 failed confirmed, attempt 2 succeeds); reverse completion across real
  process death for both success and typed-failure branches; all six mismatch mutations plus an
  uncatchable mismatch and the cross-branch frontier case.

### Public probe API names and defaults

- `branch-cases.ts`: `REPLAY_SDK_RUNTIME_SOURCE`, workflow sources (`REVIEW_WORKFLOW_SOURCE`,
  `NESTED_FANOUT_SOURCE`, `CAUGHT_FAILURE_SOURCE`, `RETRY_SOURCE`, `FLOATING_PROMISE_SOURCE`,
  `POLICY_UNCAUGHT_SOURCE`, `UNCAUGHT_MISMATCH_SOURCE`, `SHARED_MUTATION_SOURCE`,
  `UNSUPPORTED_CLOSURE_SOURCE`, `DIRECT_ASYNC_API_SOURCE`, `NATIVE_RACE_SOURCE`,
  `MUTATED_SOURCES`, `FRONTIER_ORIGINAL_SOURCE`, `FRONTIER_MISMATCH_SOURCE`,
  `PARALLEL_FAILURE_SOURCE`), script builders (`reviewScript(runId, variant, reverse?)`,
  `nestedScript`, `caughtFailureScript`, `retryScript`, `floatingScript`, `policyScript`,
  `parallelFailureScript`, `frontierOriginalScript`, `opKey`), and
  `validateReplaySource(source)` returning `{ok}` or `{ok: false, code, message}`.
- `replay.ts`: `openReplayHost({home, evaluator, hooks?})` with `admit`, `resume`,
  `waitForTerminal`, `snapshotDoc`, `snapshotHistory`, `inspect`, `close`; `readReplayLedger(home)`
  at `<home>/launches.json`; `runReplayOwnerMain(argv, {evaluator})`; effect family
  `argos.v2.replay.effects`; tasks `argos.v2.replay.root`/`argos.v2.replay.child`. Script defaults:
  `settlementOrder: []`, `policy.allowedRoles: null` (unrestricted), `maxAttempts: 2`; attempt 1
  uses `<key>#1`, a confirmed retry uses `<key>#2`. No production API or dependency was added.

### Commands, OS and Node results

macOS 27.0.1 (build 26A434), arm64, Node v26.12.1:

```sh
shasum -a 256 docs/argos-v2.md
# 9de6ab8a6db713d044bb5051aed597d649ff5c909debdb1653b14e7234fef14e
npm test                     # build ok; 161 test files / 1,820 tests passed (14.47 s)
npm run typecheck            # tsc -b + every test graph; svelte-check 0 errors / 0 warnings
npx vitest run --config vitest.e2e.config.ts packages/core/test/e2e/v2/replay-probe.test.ts
# first targeted run after probe/test draft: 4 passed / 3 failed (tokenizer arrow, mutation role
# denied before kind check, owner config shape); second: 5 passed / 2 failed; final: 1 file / 8 tests passed (~16.2 s)
```

Ubuntu 24.04.5 LTS aarch64, kernel `7.2.12-orbstack-00394-gbecdd6130068`, Orb VM `argos-v2`,
Node v26.12.1:

```sh
tar cf - packages/core/test/e2e/v2 | orb -m argos-v2 bash -ec 'cd ~/argos; tar xf -; npm run build && npx vitest run --config vitest.e2e.config.ts packages/core/test/e2e/v2/replay-probe.test.ts'
# build ok; 1 file / 8 tests passed (~6.5 s)
```

Deviations: the probe and its test were authored in the same working cycle rather than the test
being run against a missing module first; the targeted runs above record the red-to-green sequence.
The reverse-order death tests use one `SIGKILL` after dispatch with reverse branch completion after
reopen (not a second kill mid-settlement). The effect document and policy validator are deliberately
unbounded/probe-grade; Phase 9/17 must bound replay data and replace the lexical validator with real
AST validation. `git status --short` lists only the three new E2E files and this modified record; no
staging, commit, amend, push, branch switch, stash, delegation or `scripts/local-restart.sh` change
was performed.

### Security, IPC and process implications

- No production code reads/writes these probe files. Temporary homes are created under the OS temp
  directory with mode `0700`; owner config (frozen compiled bytes, script/outcomes) is written `0600`
  inside that temp home and contains only synthetic test inputs.
- The owner child is spawned without a shell, with a minimal environment (`HOME`, `TMPDIR`, `PATH`,
  `LANG=C`, `LC_ALL=C`, `TZ=UTC`, no `ARGOS_*`), ignored stdio and an IPC channel carrying only named
  barrier messages/release names. `SIGKILL` cleans it before reopen; every child is also killed in
  `afterEach`.
- Every workflow evaluation runs in the Phase 1 OS-confined helper from frozen compiled bytes, not
  in the host or owner process. The helper receives no RPC token, database handle, host file path or
  credential; no adaptive time/randomness/Node API is exposed. The evaluator is discarded at every
  durable wait.
- The independent launch ledger stores only run id, operation key, attempt number and launch id, not
  prompts, results, source or secrets. No real executor, credential or v1 token/database/lock/schedule
  was touched.

### Open risks carried forward

- Transparent replay succeeded for the §2 API with the isolated evaluator: no narrower SDK or explicit
  resumable-function redesign is required by Phase 3. Production still needs bounded replay history,
  bounded evaluator/bridge frames, strict command validation on the daemon side (the probe host
  re-validates, but production cannot trust helper-supplied canonical strings), and AST-level source
  validation instead of the probe tokenizer.
- Rejoin-pending and reverse completion work because the probe parks the root on a selected child and
  re-evaluates at each settlement; production must persist scheduling decisions that affect replay
  (settlement/wait selection) with the authoritative effect history and ensure reservation release is
  idempotent under repeated/replayed settlement.
- Mismatch and policy failures are uncatchable because they are reported outside workflow exceptions;
  production must keep that boundary in the evaluator/daemon protocol and never turn a policy failure
  into an ordinary caught typed operation failure.
- Phase 4 remains the go/no-go owner for limits, single ownership and supported-platform evidence on
  both hosts.

## Argos v2 Phase 4 feasibility record — single ownership, operator policy and operating limits

Date: 2026-12-23 (Phase 4 follow-up round 2 pre-lock review fixes, round 3 historical decision A
NO-GO, and round 4 operator decision B sampled workload-tree RSS)
Status: **Revised Phase 4 gates pass on macOS and Orb Linux under operator decision B: a sampled
256 MiB total-RSS monitor across the compiler/evaluator and every descendant, not a hard cap.
Transient overshoot above the threshold and unbounded polling latency are possible; the entire
tree is killed on observed excess, unavailable accounting refuses before launch with zero launches,
and incomplete/missing accounting while active aborts the tree. Round 3 decision-A hard
aggregate-RSS NO-GO is retained below as superseded history. No hard cap is claimed. Phase 4 is
not locked/approved by this record; independent verification and operator lock remain separate,
and no production code was added.**
Baseline: branch `feat/argos-v2` at `0769125` (Phase 3, clean execution checkout); approved spec
`docs/argos-v2.md` SHA-256 `9de6ab8a6db713d044bb5051aed597d649ff5c909debdb1653b14e7234fef14e`
verified before implementation. No stage, commit, stash, amend, push, branch or delegation was
performed; `scripts/local-restart.sh` is untouched and no v1 production/operator state was read,
modified or opened.

Scope: Phase 4 originally created the E2E probes and tests
`packages/core/test/e2e/v2/{startup-probe,limits-probe}.test.ts`,
`packages/core/test/e2e/v2/probes/{owner,clients,limits}.ts`, `docs/v2-policy.md` and this record.
Follow-up round 1 modified those seven files and additionally:
`packages/core/test/e2e/v2/probes/native.c` (new, test-only N-API addon),
`packages/core/test/e2e/v2/probes/isolation.ts` (resource-limit integration) and
`packages/core/test/durable/scripts.test.ts` (proven fixture-race fix only). Round 2 modified only
`docs/{v2-policy,v2-feasibility}.md` and those same seven test/probe files
(`startup-probe.test.ts`, `limits-probe.test.ts`, `probes/{native.c,limits,isolation,owner,clients}.ts`);
`scripts.test.ts` is preserved unchanged from round 1. Round 3 modified only
`docs/{v2-policy,v2-feasibility}.md`, `packages/core/test/e2e/v2/limits-probe.test.ts` and
`packages/core/test/e2e/v2/probes/{native.c,limits,isolation}.ts`; `scripts.test.ts` and the other
probe files are unchanged, and no new files/dependencies were added. Round 4 (operator decision B)
modified only those same two docs and four probe/test files
(`packages/core/test/e2e/v2/limits-probe.test.ts`, `probes/{native.c,isolation,limits}.ts`);
`startup-probe.test.ts`, `probes/{owner,clients}.ts`, `scripts.test.ts` and all earlier uncommitted
Phase 4 work are preserved unchanged, and no new files/dependencies were added. No production
source, manifest, lockfile, dependency, CLI, SDK, provisioning, v1
database/token/lock/schedule, or Phase 5 work was changed. All E2E probes are excluded from
`npm test`; tests use isolated `/tmp` homes removed in `afterEach`, synthetic tokens/roots only, and
kill/await every child process.

### Hosts, exact versions and prerequisites

| Component | macOS host | Linux Orb (`argos-v2` VM) |
|---|---|---|
| OS | macOS 27.0.1 (build 26A434), arm64 | Ubuntu 24.04.5 LTS (noble) aarch64, kernel `7.2.12-orbstack-00394-gbecdd6130068` |
| Node.js | v26.12.1 | v26.12.1 |
| TypeScript | 7.0.2 pinned platform compiler | 7.0.2 pinned platform compiler |
| Vitest | 5.1.0 (existing root dev dep) | 5.1.0 |
| Native probe build | Apple clang 21.0.0 (`/usr/bin/cc`), Node-API headers `/opt/homebrew/include/node` | gcc 13.3.0 (`/usr/bin/cc`) and make installed in the VM only with the user-approved `sudo apt-get update && sudo apt-get install -y build-essential`; headers `/usr/local/include/node` |
| Ownership lock | compiled native addon in owner process (no Python) | compiled native addon in owner process (no Python) |
| Python 3 | 3.9.6 present; used only by the optional standalone CPU under/over primitive control | 3.12.3 present; used only by the existing Phase 1 Linux seccomp wrapper and the optional standalone CPU primitive control; **never** for ownership |
| hc | existing host `hc` 0.1.23 (protocol generation 1, core id `536a28d78e2b957cac3e00757e2552ab`, 5 templates); host installation untouched | **now provisioned VM-local**: `hc` 0.1.23 installed from the official verified `releases.herdr.dev` distribution under `/home/dt/.local/share/herdr-core/0.1.23/` with symlink `/home/dt/.local/bin/hc`; isolated session `argos-v2-phase4` under `/home/dt/.local/{run,state,config}` |
| Orb sync | — | `tar cf - packages/core/test/e2e/v2 packages/core/test/durable/scripts.test.ts \| orb -m argos-v2 bash -ec 'cd ~/argos; tar xf -; ...'` |

No npm dependency was added. Node built-ins (`node:sqlite`, `node:net`, `node:child_process`,
`node:crypto`, `node:fs`), the existing pinned TypeScript/compiler, the existing E2E probes, a C
compiler plus Node-API headers for the E2E-only native addon, and (on Linux) `/usr/bin/python3` for
the existing Phase 1 seccomp wrapper are the prerequisites for these probes. `native.c` is
compiled at test runtime into an OS temp directory and is never a production dependency, package
asset or shipped binary. The Orb VM hc installation used no remote install script: the official
`https://releases.herdr.dev/core/latest.json` manifest was fetched, its `linux-aarch64` target URL
was checked to be under `https://releases.herdr.dev/core/`, the tarball was downloaded with
`curl -fsSL`, its SHA-256 was verified against the manifest value
`7ea2d4a3ed1d5b8b93331f72666aabf6e219dc73c1791a84ab4ff4a6ef93483d` with `sha256sum -c`, the tarball
was listed (only `herdr-core`, `LICENSE`, `THIRD-PARTY-NOTICES`) and extracted; nothing was
installed on the host or a shared mount and the existing host hc was not changed.

### Step 1 — OS-released ownership lock in the owner lifetime (native, no Python helper)

Ownership now uses the **E2E-only native addon** compiled from `probes/native.c`:
`lockFcntl(fd)` acquires a whole-file POSIX record write lock (`fcntl(F_SETLK, F_WRLCK)`) on an fd
opened by the owner process, sets `FD_CLOEXEC`, and returns `0` or the errno; `unlockFcntl`/close
releases it. Because the fd belongs to the owner process itself:

- the kernel releases the lock when the owner exits or is `SIGKILL`ed, even if a spawned worker
  child is still alive;
- a spawned child cannot inherit the lock (`FD_CLOEXEC` plus record-lock process semantics), so
  killing any helper/worker never releases or transfers ownership;
- there is no separate lock-holder process whose death can free the lock while the owner still
  runs. `owner-ledger.jsonl` records `locked` with `lockOwnerPid` = owner PID and `helperPid: null`;
- a missing/unloadable/incompatible native addon fails closed (`lock_unavailable`) **before** any
  lock file, database, token, stale-endpoint replacement or ledger write.

`probes/owner.ts` / `probes/clients.ts` preserve the Phase 4 protocol and proofs: private
Unix socket `0600` in a `0700` home, home-bound handshake (protocol major 1, real home identity,
SHA-256+`timingSafeEqual` token), 1 MiB length-prefixed frames, 32-byte hex token never in argv,
metadata, ledger, responses or stderr, overlong socket-path refusal before lock/DB/stale metadata,
lock before SQLite open or stale socket/metadata removal, detached `stdio:"ignore"` startup,
disconnected stdio, process-group isolation, 10 s readiness bound and `daemon_unavailable` on a
slow/never-publishing winner. Round 2 fixes: client readiness now uses **one monotonic absolute
deadline** (`process.hrtime.bigint`) across connect, hello response and all retries with no 50 ms
floor overshoot and rechecks the deadline before accepting a crossed response; a delayed valid
hello answered after the deadline is refused `daemon_unavailable` at ~400 ms for a 400 ms budget
(macOS 428 ms test / Linux 428 ms, including shutdown) without spawning a candidate. Both the owner
and clients refuse a symlinked or dangling-symlinked home token (`token_invalid`, never followed or
replaced), tested against a real symlink, a dangling symlink, and a running owner whose token path
is swapped for a symlink. The lock comparison runs through the native addon with a
child holding a duplicated fd (no Python): `fcntl` is released after the holder is killed even
while the child lives (`inheritedByForkedChild=false`, `freeWhileChildAlive=true`); `flock` stays
held while the child lives (`inheritedByForkedChild=true`); `wx` lockfile and Unix socket paths
remain stale after owner death. `SELECTED_LOCK_MECHANISM = "fcntl"` is unchanged.

Startup evidence (10/10 tests on both hosts, including two round 2 tests):

- **Lock before storage/stale removal:** paused at `after-lock`, ledger is `["locked"]`; no
  `v2.sqlite`, metadata/token/socket replacement; a competing cold candidate exits 0 (joined).
  After release the ledger order is `locked → stale_removed → token_ready → db_opened → listening →
  ready`; `v2.sqlite`, token, metadata, socket and lock file are `0600`, home `0700`.
- **20 simultaneous cold clients:** all released together by an IPC barrier; exactly one owner
  (`locked`/`db_opened`/`listening` once each); 15 distinct request IDs → 15 runs/15 receipts,
  5 duplicates return the same `runId` (`created:false`); conflicting payload refused
  `request_conflict` with counts unchanged; cold race 850 ms macOS / 387 ms Linux.
- **Refusals:** wrong token `unauthorized`, wrong home `home_mismatch`, wrong protocol
  `protocol_incompatible`; refusals never spawn or replace the endpoint; metadata/ledger remain
  byte-identical; the owner stays healthy.
- **Readiness / detached startup:** slow winner joined in <10 s; never-publishing winner causes
  `daemon_unavailable` after the bounded ~10 s with no second DB (test duration 10.65 s macOS /
  10.24 s Linux in round 2, including the slow-winner half); a response crossing its absolute
  deadline is refused without spawning; parent exit and client process-group `SIGKILL` leave the
  detached owner serving in another group; stdio metadata reports `character` for all three fds.
- **Owner `SIGKILL` recovery:** with a live spawned worker child, the owner is killed, the child
  stays alive, the fcntl lock is immediately free, stale socket/metadata remain, and a new owner
  removes stale metadata under lock, reopens the same SQLite and serves the admitted run (two
  `locked` entries). A second `SIGKILL` paused at `after-lock` leaves no DB/socket and frees the
  lock. The new follow-up test kills the spawned helper while the owner lives and proves the lock
  stays held (`tryOsLock` still refused), a competing candidate still exits busy without
  metadata/ledge changes, and the missing-addon path exits 2 `lock_unavailable` with no DB, lock
  file, ledger or stale-endpoint change.

### Step 2 — Operator policy contract (`docs/v2-policy.md`)

`docs/v2-policy.md` specifies `<v2-home>/policy.json` version 1: private home/file ownership and
permissions, canonical real project roots with realpath containment, strict role →
executor/target grants (`hc`/`paseo`/`rex`), `workers.trust = "trusted"` only (untrusted/isolated
refused `worker_isolation_unsupported`; worktree is not a sandbox), `workers.write` read-only or
isolated-worktree (`shared` refused `write_mode_unsupported`), `approvals.mode = "voluntary"` only
(mandatory refused `mandatory_approval_unsupported` because the shared local token cannot prove a
human), and all required finite integer limits (operator may reduce only; program options may narrow
only). Policy is reloaded/revalidated on every admission and dispatch boundary: removal/change of
role, target or allowed root revokes frozen grants, invalid/missing edits fail closed
(`policy_invalid`/`policy_missing`) with no fallback, and project-supplied files/submission fields
never grant authority. Round 2 makes role resolution an own-key lookup on a null-prototype role map,
so inherited names (`constructor`, `toString`, `hasOwnProperty`, `__proto__`) are `policy_denied`
unless explicitly declared (regression test first failed `constructor: expected true to be false`,
then passed; a declared `constructor` grant still resolves). Round 3 recorded `helperMemoryBytes` as the hard total-RSS ceiling (historical A, superseded by
round 4 decision B below; its NO-GO and refusal test are retained as history only). Round 4 makes
`helperMemoryBytes` the operator-approved **sampled total-RSS threshold** across the whole
workload tree (not heap and not a hard cap), with monitor preflight refusal
`resource_monitor_unavailable` before launch when accounting is unavailable and fail-closed abort
on incomplete/missing accounting while active; an explicit hard-only requirement still refuses
`hard_tree_rss_cap_unsupported`. `evalCpuMs` is an OS `RLIMIT_CPU`-class ceiling with an
independent 5 s whole-eval parent watchdog, and `compileMs` is the empirically expired 30 s
compiler timeout; the three policy probe tests remain green on both hosts, plus five round 4
approved sampled-monitor tests. Production policy implementation remains Phase 7/17 work.

### Step 3/4 — Approved limits, trial inputs and actual enforcement evidence

The approved defaults (`docs/argos-v2.md` / plan) remain **unchanged**: 100 SDK operations per run,
12 fan-out items, 3 concurrent workers per run, 2 total attempts per agent call, 24-hour run
deadline including waits. Every boundary/+1 below was exercised with the actual isolated compiler
or evaluator (or the OS/process primitive noted), never only by incrementing a simulated counter.

| Limit / trial input | Boundary result (actual enforcement) | measured macOS | measured Linux (Orb) | +1 result |
|---|---|---|---|---|
| 100 SDK operations | 100 sequential actual eval ops accepted (`operations=100`, `agentCalls=100`); parallel container counts 1 (12 fanout = 13 ops; 3×2 nested = 10 ops); replay mode 100 calls → `operations=0`, `replayedOperations=100` | compile 159 ms, eval 150 ms | compile 87 ms, eval 74 ms | 101st op → `operation_limit` |
| 12 fanout | 12 actual parallel items accepted with `concurrency=3`, `operations=13`, `maxWorkers=3` | parallel eval 149 ms | parallel eval 75 ms | 13 items → `fanout_limit` before any worker |
| 3 workers/run shared nested | 3×2 nested actual parallel max active agents = 3 (`maxWorkers=3`), input order preserved; requested `concurrency=4` → `worker_limit` | nested eval 148 ms | nested eval 84 ms | 4 workers explicit refused |
| 2 attempts/agent call | model 1st/2nd allowed, replay settlement consumes 0 | — | — | 3rd `attempt_limit` |
| 24 h deadline incl waits | fake clock boundary exactly 24 h allowed; pending gate/wait does not reset; +1 ms → `run_deadline_exceeded` | — | — | 24 h + 1 ms refused |
| 30 min attempt | fake-clock attempt boundary exactly allowed then +1 refused `attempt_timeout` | — | — | +1 refused |
| 256 MiB **total RSS workload tree** (operator decision B sampled threshold; **not a hard cap**) | Round 4 current: approved admission validates policy first then monitor preflight; admitted compile/eval execute under the policy-forced sampled monitor (configured probe interval 20 ms; no unmonitored fallback or caller override). Positive approved compile+eval pass; monitor threshold exact 256 MiB accepted, +1 B killed `memory_limit_exceeded`; real external-memory eval over-cap and 200 MiB synthetic compiler child tree killed with child marker observed then cleaned (`processes 2/4`, marker observed 1); unavailable accounting preflight refused `resource_monitor_unavailable` zero-launch; incomplete/missing/zero accounting while active aborted tree `resource_monitor_unavailable` with child observed/cleaned; explicit hard-only requirement still `hard_tree_rss_cap_unsupported`; policy-first checks preserved. Historical round 3 A hard-ceiling NO-GO retained as superseded; sampling is not a hard cap, transient overshoot expected and polling latency not guaranteed; under diagnostic sampler: under-cap 40 MiB eval ok, over-cap 400 MiB killed, missing/runtime-fail/zero-process/incomplete accounting fail closed; verified exit stops sampling | approved: compile 164 ms / eval 149 ms, peak 63,307,776 B samples 7; threshold exact 268,435,456 B ok, +1 268,435,457 B `memory_limit_exceeded`; real over eval peak 310,673,408 B / 175 ms; compiler child peak 335,462,400 B / processes 2 / marker observed 1 / 755 ms cleaned; active incomplete/missing/zero marker observed 2 and cleaned; diagnostic under 122,617,856 B, over 435,208,192 B / 176 ms, compiler tree 293,142,528 B / processes 2 / 237 ms; pressure `memory_limit_exceeded` 240 ms | approved: compile 91 ms / eval 76 ms, peak 87,584,768 B samples 4; threshold exact 268,435,456 B ok, +1 268,435,457 B `memory_limit_exceeded`; real over eval peak 315,392,000 B / 113 ms; compiler child peak 300,298,240 B / processes 4 / marker observed 1 / 604 ms cleaned; active incomplete/missing/zero marker observed 2 and cleaned; diagnostic under 131,563,520 B, over 414,498,816 B / 109 ms, compiler tree 300,363,776 B / processes 4 / 90 ms; pressure `memory_limit_exceeded` 136 ms | **PASS under decision B sampled monitor on both hosts** (explicit hard-only refusal retained; no hard cap claim; peaks are sampled overshoot evidence) |
| 2 CPU s per eval | launcher installs an OS CPU limit before the helper executes (macOS `/bin/sh` `ulimit -t 2`; Linux Python seccomp wrapper `RLIMIT_CPU` 2 s soft / 3 s hard); infinite-loop eval terminates with `evaluation_cpu_limit` at ~2 s; healthy control eval passes afterwards; observed semantics differ by OS and are recorded exactly | eval 2,009 ms `SIGXCPU`; standalone primitive soft = hard = 2 s: 2,009.8 ms `SIG:24` | eval 1,997 ms, bash/unshare shell exit 152 (`128 + SIGXCPU`); standalone primitive soft = hard = 2 s: 2,000.1 ms `SIG:9` (`SIGKILL`) | ceiling not exceeded; Linux soft/hard fallback is a property of the eval wrapper, not the standalone soft=hard primitive |
| 5 s eval wall | **independent 5 s whole-eval parent watchdog** (`EVAL_PARENT_WATCHDOG_MS = 5000`, clamped even if a test passes a larger override) bounds spawn-to-close; the helper VM timeout remains an inner control; no CPU-disabled control is relied on. Async-stalled evaluation (`await new Promise(() => {})`) is tested under **normal** 2 s CPU enforcement: the Phase 1 helper busy-polls while pending, so the CPU limit terminates it before the 5 s parent watchdog (VM timeout alone cannot end a pending async promise) | `asyncStalled` 4,402 ms `SIGXCPU` / `evaluation_cpu_limit`; CPU loop 2,009 ms | `asyncStalled` 2,416 ms exit 152 / `evaluation_cpu_limit`; CPU loop 1,997 ms | bounded under 5 s; see wall caveat below; production helper should replace busy-poll |
| 30 s compile timeout | **actual expiry**: deterministic benign synthetic compiler fixture hangs (mac Node script / Linux native C binary), helper `spawnSync` timeout fires at 30 s and returns `compilation_timeout`; the test **observes the compiler grandchild exists before cleanup** (`observedMarkerProcesses=2` both hosts) and the marker scan confirms the compiler and grandchild are gone afterwards; healthy compile control passes immediately after; macOS sandbox profile allows the trusted helper to signal its compiler child (`target children`) | 31,460 ms; observed marker processes 2; peak process count 3; cleaned | 30,211 ms; observed marker processes 2; peak process count 5; cleaned | measured compile 169 ms / 92 ms ≪ 30 s; real expiry proved |
| 256 KiB source | exact source accepted by actual isolated compile; compiler child stats | 165 ms wall, sourceRss 89,636,864 B; compiler files 63/lines 11,668/mem 7,096 K/time 0.006 s | 88 ms wall, sourceRss 92,381,184 B; compiler files 63/lines 11,668/mem 7,034 K/time 0.009 s | 262,145 B → `source_too_large` |
| 64 KiB JSON value | exact 65,536-byte input accepted by actual isolated eval | 147 ms | 78 ms | +1 B → `invalid_request` |
| 64 KiB result | exact 65,536-byte outcome accepted by actual isolated eval | 147 ms | 86 ms | +1 B → `result_too_large` |
| 1 MiB frame | exact 1,048,576-byte request accepted by actual compile helper (`_pad`) | 158 ms | 87 ms | declared +1 header → `frame_too_large` (<1 KiB compact response) |
| 16 MiB replay / run | capacity = 16 MiB − 4,096 B terminal-failure reserve accepted; actual SQLite write/read of full doc incl terminal failure at capacity (16,777,212 canonical bytes) | write/update 29 ms | 14 ms | capacity +1 → `replay_limit`; failure reserve cannot be exceeded |
| 256 MiB helper memory (heap-only legacy rows) | normal eval at `--max-old-space-size=256`; under-cap 40-chunk allocation succeeds; allocation pressure aborts V8 heap or crosses total-RSS monitor | normal RSS 84,705,280 B; under 117,800,960 B; pressure `memory_limit_exceeded` 195 ms | normal RSS 83,628,032 B; under 116,420,608 B; pressure `memory_limit_exceeded` 110 ms | > heap cap or > total RSS → killed `helper_exited` / `memory_limit_exceeded`; healthy control after passes |
| 6 workers/home | model 3+3 accepted, 7th from another run → `home_worker_limit`; 6 actual isolated evals concurrently all healthy under memory cap | 6 concurrent evals 171 ms | 6 concurrent evals 115 ms | 7th refused |

**Terminal failure reserve:** `TERMINAL_FAILURE_RESERVE_BYTES = 4,096` is subtracted from the
16 MiB replay document cap (`reserveReplayBytes` accepts at most 16,773,120 stored bytes; the
terminal-failure write then reaches 16,777,216 bytes), and `queuedEvents = 500` reserves one slot,
so at capacity a normal event is refused at 499 while the terminal failure event still fits.
`writeTerminalFailure`/`appendTerminalFailureEvent` reject a second failure write. The replay test
writes/reads the full boundary document including the failure field in real SQLite without
truncation; `makeReplayDocumentWithBytes`/`makeTerminalFailureWithBytes` enforce exact UTF-8 byte
sizes.

**Final proposed limits (units explicit; only the first five values are already approved):**

| Category | Proposed limit | Unit / note |
|---|---|---|
| SDK operations | 100 per run (approved default) | new operation counted once; parallel container counts 1; replay 0 |
| Fan-out / queue | 12 items per parallel (approved default); 16 pending gates; 500 queued events (499 normal + 1 terminal reserve) | count |
| Workers | 3 active per run (approved default, shared nested); 6 per home | concurrent agent workers |
| Attempts | 2 total per agent call (approved default) | count; replay settlement 0 |
| Byte limits | source 256 KiB; SDK types 128 KiB (Phase 1); JSON value 64 KiB; result 64 KiB; frame 1 MiB; replay 16 MiB per run incl 4,096 B reserve; policy 64 KiB | UTF-8 bytes; reject, never truncate |
| Schema | depth 16; 256 nodes; 16 KiB canonical descriptor | depth/nodes/UTF-8 bytes; `schema_limit` |
| Event | 8 KiB max per event; 500 queued per run (1 reserved) | UTF-8 bytes/count; oversized rejected |
| Helper | **operator decision B sampled total RSS threshold 256 MiB across workload tree** (helper + compiler/evaluator descendants) — sampled monitor, **not a hard cap**: transient overshoot possible, no guaranteed polling latency; observed excess kills entire tree; monitor preflight unavailable refuses before launch; incomplete/missing accounting while active fails closed. Configured probe interval 20 ms; eval CPU 2 s (mac `ulimit -t 2`, Linux wrapper `RLIMIT_CPU` 2 soft/3 hard); independent 5 s whole-eval parent watchdog + helper VM timeout; compile 30 s (real helper timeout) | bytes/seconds; policy-forced threshold/interval/controls, no caller weakening or unmonitored fallback; explicit hard-only requirement still refuses `hard_tree_rss_cap_unsupported` (round 3 A NO-GO retained historical) |
| Time | run deadline 24 h (approved default) including waits; attempt 30 min; readiness 10 s; proposed idle exit 5 min (constant only, lifecycle is Phase 8) | wall/clock units; fake-clock tests |

**Honest gaps/caveats in resource enforcement (round 4 decision B; round 3 A history retained):**

- **Sampled monitor, not a hard cap; round 3 decision A is superseded history.** Under operator
  decision B (round 4), approved execution monitors aggregate RSS across the helper/evaluator and
  every descendant with the parent native addon (Linux `/proc`, macOS `libproc`/`taskinfo`) at a
  configured probe interval of 20 ms, kills the entire workload tree on an observation strictly
  above the threshold (exact 256 MiB accepted, +1 B killed `memory_limit_exceeded`), and has no
  unmonitored fallback. Sampling is **not** an OS hard cap: transient overshoot above 256 MiB is
  possible (measured real over-cap peaks ~311–336 MiB on macOS and ~300–315 MiB on Orb,
  with diagnostic over-cap peaks up to ~435/414 MiB in round 4), and detection latency depends on OS
  scheduling plus sampling/kill time; the probe promises neither every sample interval nor bounded
  latency nor zero overshoot. Approved admission validates policy first, then runs monitor
  preflight (build/load native addon and sample a live process tree); unavailable accounting
  refuses `resource_monitor_unavailable` with zero launches. Incomplete or missing accounting while
  active (unreadable/malformed `/proc`, failed `PROC_PIDTASKINFO`, active `root_not_found`,
  zero-process snapshot, thrown sampler failure) fails closed `resource_monitor_unavailable` and
  kills the tree; a verified root exit stops sampling without false failure. Policy-forced
  threshold/interval/CPU/wall/controls cannot be overridden by ordinary caller options; only
  E2E-only `syntheticCompiler` and namespaced `testOnly` fault hooks exist. Round 3 decision A
  (hard aggregate ceiling) found no proven unprivileged hard mechanism on either host (details
  below) and recorded NO-GO; that NO-GO is retained as historical/superseded evidence, not current
  status. An explicit hard-only requirement (`requireHardTreeRssCap`) is still refused
  `hard_tree_rss_cap_unsupported` before launch. **No hard cap is claimed.**
- **The 5 s wall ceiling is enforced by an independent parent watchdog; this Phase 1 helper's
  2 s CPU limit still fires first for CPU and busy-poll work.** `modeTimeout("eval")` and an
  override clamp give one 5 s whole-eval parent watchdog from spawn to close; a crossed deadline is
  killed as a bounded failure. The helper's own 5 s VM timeout remains an inner control but cannot
  stop a pending async promise; the async-stalled fixture is now tested under **normal** 2 s CPU
  enforcement with no CPU-disabled control (macOS: 4,402 ms wall, `SIGXCPU`,
  `evaluation_cpu_limit`; Linux: 2,416 ms wall, shell exit 152, `evaluation_cpu_limit`). A CPU-bound
  loop dies at ~2 s CPU first. Phase 6's production helper must replace the busy poll with an
  efficient wait if an idle evaluation is expected to consume wall time without CPU; no wall-only
  asynchronous observation is claimed.
- **The 30 s compiler timeout is proved by a synthetic benign fixture, not real TypeScript
  compilation.** No permitted ≤256 KiB source made the pinned compiler run 30 s (real compile
  92–169 ms); the synthetic fixture exercises the real timeout and child cleanup. The test now
  polls the marker process table during the wait and asserts the compiler grandchild existed
  (`observedMarkerProcesses = 2` on both hosts) before timeout cleanup, then confirms zero marker
  processes remain. macOS runs the fixture as a Node script (the sandbox profile grants
  `signal (target children)` only in compile mode so the helper can stop its compiler child); Linux
  compiles a native benign C fixture from stdin at test time because a shebang script inside the
  chroot returned `EACCES`. Neither fixture is a fake worker or production code.
- **Standalone CPU primitive control still uses Python, and its OS semantics differ from the eval
  wrapper.** `limits.measureCpuLimit()` retains the Phase 4 Python 3 `RLIMIT_CPU` under/over
  primitive test with soft = hard = 2 s: macOS observed 2,009.8 ms and `SIG:24` (`SIGXCPU`), Linux
  observed 2,000.1 ms and `SIG:9` (`SIGKILL`, because soft = hard gives no lenient trap window).
  The actual evaluation path and ownership path do **not** use Python for CPU or locking (macOS
  uses `/bin/sh ulimit -t 2` and observed `SIGXCPU` at ~2.0 s; Linux sets `RLIMIT_CPU` to 2 s soft /
  3 s hard in the existing seccomp Python wrapper that Phase 1 already required, observed as the
  bash/unshare shell exit 152 = 128 + `SIGXCPU` at ~2.0 s). Python remains a Linux isolation
  prerequisite only.
- **Production packaging of the sampled monitor asset and the busy-poll caveat remain open.**
  The native addon and synthetic C fixture are compiled at test runtime from `probes/native.c` /
  generated C and are not packaged; Phase 6 must decide how to ship/build the production
  lock/resource helper asset and replace or bound the Phase 1 busy-poll helper if wall-only async
  waiting matters. Decision B accepts the sampled 256 MiB threshold (not a hard cap); explicit
  hard-only requirements remain refused. The standalone Python CPU control is not part of the
  production path. Revised Phase 4 evidence passes on both hosts; this record does not lock the
  phase or invent approval.

### hc automated installation verification (read-only metadata, no worker launches)

The limit probe calls the production `src/hc/client.ts` read-only against the resolved endpoint:
`hello`, `server.status` and `templates.list` only — never `terminal.list`/`terminal.read`/launch,
so no private terminal data or worker is touched. A raw hello line is also read with a 64-byte cap
to prove **metadata-hello-only** bounded-line refusal. Round 2 separates the evidence explicitly:
`metadataHello = {scope:"metadata-hello-only", capBytes:64, boundedLineRejected:true, call:"hello"}`;
`workerOutput = {scope:"worker-output", exercised:false, bounded:null}` (worker output is NOT
exercised by this automated probe); `clientDefaultMaxLineBytes = 8,388,608` is the client-configured
cap, not a server worker-output observation. The optional mode reports a missing prerequisite
honestly; the explicitly required positive mode `ARGOS_V2_REQUIRE_HC=1` fails the test when the
verified branch is missing (the helper `hcEvidenceRequirementSatisfied` is tested both satisfied and
failing for a missing prerequisite). The verification commands below use `ARGOS_V2_REQUIRE_HC=1`
explicitly. A separate manual terminal-output check on an isolated core — not this automated probe
— is recorded immediately below.

- **macOS (existing host hc, unchanged, required positive branch PASS):** verified `hc` 0.1.23,
  protocol generation 1, core id `536a28d78e2b957cac3e00757e2552ab`, server PID `53993`, 36 methods,
  5 templates, `metadataHello.boundedLineRejected = true`, `workerOutput.exercised = false/bounded = null`,
  `launchedWorkers = 0`.
- **Linux Orb (isolated VM-local hc, required positive branch PASS):** verified the **same official
  binary version** `hc` 0.1.23, protocol generation 1, isolated core id
  `b53c04054939b22af077c041c425a89a` (a fresh isolated state directory generates a distinct core id
  from the host `536a...`; earlier isolated runs generated `9edfd7c1...` / `99e81e6d...`), live
  server PID `204562`, 36 methods, `templateCount = 0` (empty isolated config, no host
  templates/private data), `metadataHello.boundedLineRejected = true`,
  `workerOutput.exercised = false/bounded = null`, `launchedWorkers = 0`. The test core was started
  with `unset HC_SOCKET` and isolated `HOME=/home/dt XDG_RUNTIME_DIR=/home/dt/.local/run
  XDG_STATE_HOME=/home/dt/.local/state XDG_CONFIG_HOME=/home/dt/.config HC_SESSION=argos-v2-phase4`,
  stopped by the command's `trap`; after the run no `herdr-core` process remained (verified with
  `ps`; the isolated state dir remains under `/home/dt/.local/state`, the run socket is gone). No
  fake substitution was used and no host hc path or session was changed.

The exact repeatable verification command for the parent (VM only; `unset HC_SOCKET` there) is:

```sh
orb -m argos-v2 bash -ec 'set -eo pipefail
cd ~/argos
unset HC_SOCKET
export HOME=/home/dt XDG_RUNTIME_DIR=/home/dt/.local/run XDG_STATE_HOME=/home/dt/.local/state XDG_CONFIG_HOME=/home/dt/.config HC_SESSION=argos-v2-phase4 ARGOS_V2_REQUIRE_HC=1
cleanup() { /home/dt/.local/bin/hc server stop --json >/dev/null 2>&1 || true; }
trap cleanup EXIT
/home/dt/.local/bin/hc server start --json >/dev/null
npx vitest run --config vitest.e2e.config.ts packages/core/test/e2e/v2/limits-probe.test.ts -t "hc metadata evidence" --reporter=verbose'
```

### Manual hc terminal check — identity, status and bounded `terminal.read` (2026-12-23)

This is separate from the automated metadata-only probe above (whose `workerOutput` remains
`{scope:"worker-output", exercised:false, bounded:null}` and `launchedWorkers:0`). It addresses
Phase 4 step 4's bounded-output check on operator-provisioned `hc` 0.1.23 without launching an
uncontrolled worker, external agent, network client or interactive command. No repository code,
test, manifest or configuration was added or changed; only this record and `docs/v2-policy.md` were
modified. The standalone script lives outside the repository at `/tmp/argos-phase4-hc-smoke.sh`
(SHA-256 `ae8d8b2805208be04b59a48f859be1dbe95bfe977bf934c7430d593059adec39`), is self-contained
(POSIX sh + Node built-ins; raw JSON-RPC over the isolated Unix socket matching the production
client's `terminal.read {terminal, lines}` request), and was run on macOS 27.0.1 arm64 and Ubuntu
24.04.5 aarch64 Orb `argos-v2`, Node v26.12.1 on both.

Prerequisites: the already operator-provisioned hc 0.1.23 (`/Users/dt/.local/bin/hc` on macOS;
`/home/dt/.local/bin/hc` on Orb), `/bin/sh`, and Node; no installation, root/privilege change,
network, host hc configuration/state, or other terminal/session read or write.

Exact repeatable commands (Orb enters `~/argos` first; the script is piped as stdin there so the
Orb VM needs no copy):

```sh
cd /Users/dt/code/github.com/argos
HC_BIN=/Users/dt/.local/bin/hc sh /tmp/argos-phase4-hc-smoke.sh
# Orb Linux:
orb -m argos-v2 bash -lc 'cd ~/argos && HC_BIN=/home/dt/.local/bin/hc sh -s' < /tmp/argos-phase4-hc-smoke.sh
```

Isolation, IPC, fixture and cleanup contract (all asserted by the script):

- Fresh `mktemp -d /tmp/argos-p4-hc.XXXXXX` (`0700`) with private `home`, `config`, `state`, `run`,
  `data`, `cache`, `tmp` subdirectories; the script unsets inherited `HC_*`/`XDG_*`, and every `hc`
  process runs under `env -i` with only those temp `HOME`/`XDG_*` paths, `PATH`, `LANG=C`,
  `LC_ALL=C`, `TZ=UTC`, unique `HC_SESSION=p4$$`; no `HC_SOCKET`/`HC_TERMINAL_*`/regular config or
  state is readable or used. The Node client connects only to the explicit isolated socket path.
- Before terminal creation the script asserts the expected socket
  (`$TMP/run/herdr-core/p4$$.sock`) did not pre-exist, is the only socket under the temp root, and
  its real path is inside that temp root; `hc --version` is exactly `hc 0.1.23`; raw `hello` and
  `server.status` confirm protocol generation 1, version 0.1.23, 32-hex core id, 36 methods, fresh
  core counts `live=0`/`finished=0`, and pid; `hello.framed=false`.
- Only two controlled terminals were created with fixed benign `/bin/sh -c` `printf` fixtures (no
  external agent/program, no interactive input, no credentials, cwd = temp root): short = 3 known
  `SHORT-0001..0003` lines; long = 2000 known numbered
  `L0001-ABCDEFGHIJKLMNOPQRSTUVWXYZ01`..`L2000-...` lines. No `terminal.list` call and no other
  terminal is addressed; only the addresses returned by these two `terminal.run` calls are
  read/removed.
- Cleanup on every path: `terminal.rm` only those two created terminals (status ends
  `finished=0`), `hc server stop --json` under the same isolated environment, waits/verifies the
  isolated core pid is gone, and removes only the temp root. Post-run checks on both hosts found
  no temp directory and no isolated core process (macOS's pre-existing host default holder pid
  54282 remained untouched; Orb had no `herdr-core` process left). A failed assertion still triggers
  the same trap cleanup.

Observed results (identical semantics on both hosts; IDs/pids are per-run):

| Observed item | macOS | Orb Linux |
|---|---|---|
| version / generation / framed / methods | 0.1.23 / 1 / false / 36 | 0.1.23 / 1 / false / 36 |
| fresh isolated core id / name / server pid | `cb88dd8c86bea8847fb291faac69ddef` / `macmini` / 39445 | `c0598c12792063a92c39e4d185b14857` / `argos-v2` / 620182 |
| initial / after both terminals finished / after `terminal.rm` | live 0, finished 0 / 0, 2 / 0, 0 | same |
| short positive: exact 3-line match, default == lines=0 | 95 chars, `complete:true`, `how:"screen"` | same |
| long `lines=0` (also default): screen only, not full 2000 | 120 lines (`L1881`..`L2000`), 4,199 chars, `complete:true`, `how:"screen"` | same |
| long `lines=5`: screen + 5 history lines | 125 lines (`L1876`..`L2000`), 4,374 chars, `complete:true`, `how:"history"` | same |
| long `lines=999` / `lines=1000` | 1,119 (`L0882`..) / 1,120 (`L0881`..), `complete:true`, 39,164/39,199 chars | same |
| long `lines=1001` and `lines=100000` | same 1,120 lines (`L0881`..`L2000`), 39,199 chars, `complete:false`, `how:"history"` | same |
| negative: `lines=-1`, `lines=1.5` | JSON-RPC `-32602`, `data.kind=invalid_params` | same |
| negative: unknown terminal `t9999` | JSON-RPC `-32000`, `data.kind=not_found` | same |
| max observed read text vs production client `DEFAULT_MAX_LINE_BYTES` | 39,199 chars vs 8,388,608 B (8 MiB) | same |

Exact `terminal.read` semantics measured on hc 0.1.23 (both hosts): the default screen when no
display is attached is 200 cols × 120 rows; `text` joins returned lines with `\n` and no trailing
newline; `lines` is the number of history lines **above** the screen and omitted means 0. `lines=0`
returns only the screen's last 120 lines (`how:"screen"`, `why:null`) even when output is longer, so
`complete:true` means the requested window is present, not that the full output was returned. For
`1 <= lines <= 1000`, hc returns the last `120 + lines` lines (`how:"history"`, `complete:true`),
capped by the 2000 available lines. For this installation the retained history is capped at 1000
lines above the screen: requesting `lines=1001` or `lines=100000` returns the same 1120 lines
(`L0881`..`L2000`) with `complete:false`, so a long output stays bounded at 1120 lines for a
finished full-row fixed-width output regardless of an arbitrarily large `lines` value. `lines` is a
line count, not a byte cap: this smoke proves line/retention bounding (largest observed read text
39,199 chars); the production client's 8 MiB response-line cap (`src/hc/client.ts`
`DEFAULT_MAX_LINE_BYTES`) is configured client-side and was not crossed; per-line byte length and
the production adapter's parsing of structured worker output remain Phase 10/11 work. No external
agent, uncontrolled worker, or worker/agent launch was performed; the two terminals were controlled
synthetic print fixtures, removed before stopping the isolated core. The automated metadata-only
probe above was left unchanged (`workerOutput={exercised:false,bounded:null}`, `launchedWorkers=0`).

### Round 3 — approved hard aggregate-RSS ceiling: unprivileged mechanism observations and refusal (2026-12-23)

The operator chose **A (hard 256 MiB total RSS across the entire workload tree: compiler/evaluator
plus descendants; no sampling substitute; refuse before launch when unsupported)**. Round 3 used
only safe bounded local observations with no root, privilege change, host setup, platform removal
or hc change. Sampling is diagnostic ONLY; per-process limits, heap, cgroup charge and VM size are
not aggregate hard RSS.

**macOS 27.0.1 (build 26A434) arm64, uid 502 (unprivileged):**

```sh
id -u; uname -srm; sw_vers                 # 502; Darwin 27.0.0 arm64; macOS 27.0.1 build 26A434
ls -ld /sys/fs/cgroup                      # No such file or directory (no cgroups)
sh -c 'ulimit -m 1024; echo set_m_rc=$?; ulimit -m; node -e "const b=Buffer.alloc(8*1024*1024); console.log(b.length)"'
# ulimit -m cannot modify limit: Invalid argument; set_m_rc=1; unlimited; 8388608
sh -c 'ulimit -v 2097152; echo set_v_rc=$?; ...'
# ulimit -v cannot modify limit: Invalid argument; set_v_rc=1; Node still allocates 8 MiB
python3 -c 'import resource; resource.setrlimit(resource.RLIMIT_RSS,(1,resource.getrlimit(resource.RLIMIT_RSS)[1]))'
# ValueError: current limit exceeds maximum limit (RLIMIT_RSS getrlimit=(9223372036854775807, ...))
/usr/bin/taskpolicy                       # absent; /usr/bin/memory_pressure present (diagnostic pressure tool)
man sandbox-exec | grep -i -E 'rss|memory|limit'  # no memory/rss/limit reference
```

Result: **no unprivileged hard aggregate-RSS mechanism**. No cgroup memory controller exists;
Seatbelt (`sandbox-exec`) has no memory limit; per-process rlimits (`ulimit -m/-v`,
`RLIMIT_RSS`/`RLIMIT_AS`) cannot be lowered here and even if set are per-process, not aggregate.
The existing diagnostic sampler was not treated as a substitute.

**Ubuntu 24.04.5 LTS aarch64, kernel `7.2.12-orbstack-00394-gbecdd6130068`, Orb VM `argos-v2`,
uid 502 (`dt`, unprivileged):**

```sh
id -u; id -un; uname -srm                    # 502; dt; Linux ... aarch64; Ubuntu 24.04.5 LTS
cat /proc/self/cgroup                        # 0::/.lxc
mount | grep cgroup                          # none on /sys/fs/cgroup type cgroup2 (rw,...,nsdelegate)
stat -c '%U %G %a %n' /sys/fs/cgroup /sys/fs/cgroup/.lxc /sys/fs/cgroup/.lxc/memory.max
# root root 755 /sys/fs/cgroup; root root 755 /sys/fs/cgroup/.lxc; root root 644 .../memory.max
test -w /sys/fs/cgroup && ...; test -w /sys/fs/cgroup/.lxc && ...   # root_cgroup_writable=no; own_cgroup_writable=no
mkdir /sys/fs/cgroup/.lxc/argos-probe-test   # Permission denied
unshare --user --map-root-user --mount bash -ec 'mount -t cgroup2 none /tmp/argos-cg-XXXX'
# mount: permission denied; unshare_rc=32 (no cgroup2 mount in user/mount namespace)
unshare --user --map-root-user --cgroup true # rc=0 (cgroup namespace only; no writable hierarchy)
stat -c '%U %G %a %n' /sys/fs/cgroup/user.slice/user-502.slice/memory.max
# root root 644 (not writable); cgroup.controllers lists cpu memory pids; systemd 255 user manager running
python3 ... setrlimit(RLIMIT_RSS,(1,...)); child bytearray(8*1024*1024)
# rss_limit_exit 0, stdout 8388608 (RLIMIT_RSS not enforced)
python3 ... setrlimit(RLIMIT_AS,(512MiB,512MiB)); node -e 'Buffer.alloc(8MiB)'
# Fatal process out of memory: Failed to reserve virtual memory for CodeRange (per-process VM, not aggregate)
```

Result: **no unprivileged hard aggregate-RSS mechanism available without host setup/delegation**.
The cgroup2 filesystem and memory controller exist, but the hierarchy is root-owned (`memory.max`
`root:root 644`), the current process cgroup is `.lxc` and not writable, and an unprivileged
cgroup2 mount is refused `EPERM`. Per-process `RLIMIT_RSS`/`RLIMIT_AS` are not aggregate (and
`RLIMIT_RSS` is unenforced). No root privilege change, delegation setup, systemd transient scope or
host modification was attempted.

**Approved-policy preflight/launch refusal (test-first then green):**

- Test-first targeted run before implementation failed with
  `TypeError: probeHardTreeRssCapability is not a function` and
  `TypeError: admitApprovedExecution is not a function` (2 failed).
- `isolation.ts` adds `HARD_TREE_RSS_CAP_REFUSAL_CODE = "hard_tree_rss_cap_unsupported"`,
  `probeHardTreeRssCapability(platform)` (conservative; returns `supported: false` with the
  platform reason for darwin/linux/other), and `IsolatedProbeOptions.requireHardTreeRssCap`; the
  launch functions refuse before resolving primitives, monitors or spawning. `limits.ts` adds
  `admitApprovedExecution` (policy load → project root → role grant → narrowed limits → hard-cap
  preflight), `runApprovedLimitsProbe`, `compileApprovedLimitsWorkflow`,
  `evaluateApprovedLimitsWorkflow` (wired to launch with the hard-cap guard), and re-exports the
  refusal code. Historical standalone diagnostics leave `requireHardTreeRssCap` unset and are
  labeled diagnostic, never approved execution; there is no sampling fallback.
- New tests (2) assert stable refusal `hard_tree_rss_cap_unsupported` before launch, policy refusals
  ahead of preflight (`policy_missing`, `project_not_allowed`, `policy_denied`, `limit_broadening`),
  and independent zero-launch: a sentinel launch primitive (`primitiveOverride`) would write a
  marker file if executed, a synthetic compiler marker has no running process, and both the
  approved wrappers (`launched=false`, `probe=undefined`) and the direct
  `runIsolatedProbe({requireHardTreeRssCap: true})` (`process.pid=undefined`) leave the marker
  absent. Both hosts log
  `approved execution refused before launch code=hard_tree_rss_cap_unsupported platform=darwin|linux
  reason=...`.

**Round 3 commands and results (Node v26.12.1 both hosts; no commit/stage/stash):**

macOS host:

```sh
npm test                     # 161 files / 1,820 tests passed (16.02 s)
npm run typecheck            # tsc -b + test graphs; svelte-check 0 errors / 0 warnings
ARGOS_V2_REQUIRE_HC=1 npx vitest run --config vitest.e2e.config.ts packages/core/test/e2e/v2/
# 5 files / 58 tests passed (97.25 s): startup 10, limits 12 (2 new approved-refusal + 6 diag + 3 policy + 1 hc), isolation 8, replay 8, transaction 20
npx vitest run --config vitest.e2e.config.ts packages/core/test/e2e/v2/limits-probe.test.ts -t "approved-policy hard aggregate-RSS" --reporter=verbose
# 2 passed | 10 skipped (12); refusal reason platform=darwin; hc metadata evidence live hello only, workerOutput unverified, launchedWorkers=0
```

Linux Orb `argos-v2` (sync + isolated VM-local hc start/stop trap; `unset HC_SOCKET`, `HC_SESSION=argos-v2-phase4`):

```sh
tar cf - packages/core/test/e2e/v2 packages/core/test/durable/scripts.test.ts | \
  orb -m argos-v2 bash -ec 'set -eo pipefail; cd ~/argos; tar xf -; npm test && npm run typecheck'
# npm test: 161 files / 1,820 tests passed (9.27 s); typecheck passed; svelte-check 0 errors / 0 warnings
orb -m argos-v2 bash -ec 'set -eo pipefail
cd ~/argos
unset HC_SOCKET
export HOME=/home/dt XDG_RUNTIME_DIR=/home/dt/.local/run XDG_STATE_HOME=/home/dt/.local/state XDG_CONFIG_HOME=/home/dt/.config HC_SESSION=argos-v2-phase4 ARGOS_V2_REQUIRE_HC=1
cleanup() { /home/dt/.local/bin/hc server stop --json >/dev/null 2>&1 || true; }
trap cleanup EXIT
/home/dt/.local/bin/hc server start --json >/dev/null
npx vitest run --config vitest.e2e.config.ts packages/core/test/e2e/v2/'
# 5 files / 58 tests passed (65.64 s); required positive hc metadata-only branch PASS
orb -m argos-v2 bash -ec 'cd ~/argos; npx vitest run --config vitest.e2e.config.ts packages/core/test/e2e/v2/limits-probe.test.ts -t "approved-policy hard aggregate-RSS" --reporter=verbose'
# 2 passed | 10 skipped (12); refusal reason platform=linux
```

**Evidence distinction retained:** live hc `hello`/`server.status`/`templates.list` metadata is
verified in the required `ARGOS_V2_REQUIRE_HC=1` mode on both hosts, while worker output remains
`workerOutput = { exercised: false, bounded: null }` (never exercised; no worker launched); the
64-byte bounded-line evidence covers the metadata hello only. The isolated Linux hc core was
started and stopped by the trap; no host hc path/session was changed. `git diff --check` passed
on tracked changes; `git status --short` lists only the scoped Phase 4 files (round 3 edits plus
unchanged pre-existing Phase 4/round 1/2 work, nothing staged or committed). **Round 3 conclusion
(historical, superseded by round 4 decision B below):** Phase 4 was NO-GO under decision A;
enabling the hard aggregate-RSS ceiling would have required a proven mechanism (e.g. approved
cgroup v2 delegation/host setup on Linux and a platform mechanism on macOS) outside scope. That
conclusion is retained as history; round 4 below supersedes the decision with the operator-approved
sampled monitor and does not claim a hard cap.

### Round 4 — operator decision B: approved sampled workload-tree RSS monitor (2026-12-23)

The operator superseded round 3 decision A and approved **B**: monitor a sampled 256 MiB total-RSS
threshold across the compiler/evaluator and every descendant instead of a hard cap. The operator
explicitly accepted that transient overshoot above the threshold is possible and that polling
latency is not guaranteed, and required fail-closed behavior when accounting is unavailable or
incomplete. No production code, manifest, dependency, privilege, microVM or Phase 5 work was added;
only the two docs and four probe/test files in scope were modified.

**Probe changes (E2E-only):**

- `probes/isolation.ts`: added exported `preflightWorkloadRssMonitor({nativeAddonPath?})`, which
  builds/loads the native tree sampler and samples a live process tree (this process) without
  launching a compiler or workload; any build/load/sample/malformed/zero-process failure returns
  `resource_monitor_unavailable`. The monitor remains mandatory on every confined launch (no
  unmonitored fallback); observed excess kills the process group (`memory_limit_exceeded`), and
  incomplete/missing/zero-process accounting while the root is active fails closed and kills the
  group (`resource_monitor_unavailable`). The explicit hard-only gate `requireHardTreeRssCap` is
  retained, including on direct `runIsolatedProbe`/`runOversizedFrameProbe`. Removed "diagnostic
  only" wording; threshold wording no longer calls the sampled monitor a hard ceiling.
  `syntheticCompiler.delayMs` (0..10000, default 0) lets the real excess test observe the benign
  compiler child before the 200 MiB allocation crosses the threshold.
- `probes/limits.ts`: `ApprovedExecutionRequest` gains optional explicit `requireHardTreeRssCap`
  and E2E-only `testOnly` fault hooks (`monitorAddonPath`, `launchSentinelPath`);
  `admitApprovedExecution` keeps policy/root/role/narrowed-limit checks first, refuses an explicit
  hard-only requirement `hard_tree_rss_cap_unsupported`, then requires monitor preflight and
  returns `admission.monitor = {mode:"native-sampled-process-tree", limitBytes, sampleIntervalMs}`.
  Unavailable accounting returns `resource_monitor_unavailable` with zero launches.
  `runApprovedLimitsProbe` no longer passes `requireHardTreeRssCap` for decision-B execution; it
  forces the policy monitor threshold (policy `helperMemoryBytes`), configured interval (20 ms),
  eval CPU (`evalCpuMs`) and 5 s eval wall watchdog on the launch, and ignores ordinary caller
  `IsolatedProbeOptions` that would weaken the threshold, interval, heap, CPU/wall controls,
  addon selection or primitive. Only the E2E `syntheticCompiler` fixture and explicit `testOnly`
  hooks pass through. No unmonitored fallback exists.
- `limits-probe.test.ts`: replaced the two round 3 A-only refusal expectations with five approved
  decision-B tests (positive approved compile+eval and forced monitor controls; policy-first and
  retained hard-only refusal; policy ceiling/monitor threshold exact and +1; real observed excess
  killing external-memory eval and a 200 MiB compiler child with child observed/cleaned; pre-launch
  unavailable accounting zero launches plus incomplete/missing/zero accounting aborting an active
  tree with child observed/cleaned). All previous safety tests were preserved (titles updated so
  they no longer call the approved monitor "diagnostic only"); 2 CPU s / 5 s wall / real 30 s
  compile timeout / byte/frame/schema/replay/budget and hc metadata tests remain intact. The
  existing `externalMemory` fixture in `probes/limits.ts` gained a bounded post-allocation busy
  hold (`50,000,000` iterations) so the 400 MiB over-cap case stays alive long enough for the
  20 ms sampler to observe and kill it deterministically (assertions unchanged; a full-run flake
  where the short allocation exited before a sample was fixed in the fixture, not relaxed).
- `probes/native.c`: header comment only updated to describe the decision-B sampled threshold
  monitor (not a hard cap; observed excess kills tree; unavailable/incomplete accounting fails
  closed); sampling behavior unchanged. `startup-probe`, `probes/{owner,clients}.ts` and
  `scripts.test.ts` were preserved unchanged.

**Test-first red check (before implementation, macOS):** targeted approved describe failed
`5 failed | 10 skipped (15)`: admission returned `hard_tree_rss_cap_unsupported` instead of
`resource_monitor_unavailable`/`ok`, `admission.monitor` was missing, and admitted launch was false.
After implementation, the five approved tests passed on both hosts. A Linux-only test-fixture issue
found during the first Orb run was that the Linux synthetic compiler retitles `argv[0]` in place
(`/probe/tslib/tsc`, 15 bytes) and truncated longer marker labels, so marker polling saw 0; test
markers were shortened to <=14 characters and the observed-child assertions stayed unchanged.

**Round 4 observed results (actual isolated processes; Node v26.12.1; macOS 27.0.1 arm64 and Orb
Linux Ubuntu 24.04.5 aarch64):**

| Evidence | macOS host | Orb Linux (`argos-v2`) |
|---|---|---|
| Approved compile+eval positive (real monitor, caller attempts to pass 1 GiB threshold/1000 ms interval/CPU disabled/512 MiB heap/missing addon ignored) | admission ok; monitor `native-sampled-process-tree`, limit 268,435,456 B, interval 20 ms; compile 164 ms, eval 149 ms; peak 63,307,776 B, 7 samples; result `accept`; `launched=true` | admission ok; same monitor/limit/interval; compile 91 ms, eval 76 ms; peak 87,584,768 B, 4 samples; result `accept`; `launched=true` |
| Policy-first + explicit hard-only refusal with zero launches | `policy_missing`, `project_not_allowed`, `policy_denied`, `limit_broadening` ahead of preflight; `requireHardTreeRssCap` → `hard_tree_rss_cap_unsupported`; direct `runIsolatedProbe` refusal has no pid, sentinel marker absent, marker processes 0 | same on Linux |
| Policy ceiling / monitor threshold boundary | `helperMemoryBytes` 268,435,456 accepted (ceiling), +1 → `limit_exceeds_ceiling`; injected sampler exact 268,435,456 B accepted (`memoryLimitTriggered=false`); +1 268,435,457 B killed `memory_limit_exceeded`, pid gone | same on Linux |
| Real observed aggregate excess kills tree | external-memory eval 40 MiB under ok (peak 124,207,104 B); 400 MiB over killed `memory_limit_exceeded` (peak 310,673,408 B / 175 ms); 200 MiB synthetic compiler child tree killed (peak 335,462,400 B, processes 2, marker child observed 1, 755 ms) and marker/pid scans confirm cleaned; healthy controls pass | under peak 130,777,088 B; over eval peak 315,392,000 B / 113 ms; compiler child tree peak 300,298,240 B, processes 4, marker observed 1, 604 ms, cleaned; healthy controls pass |
| Unavailable accounting before launch | missing addon and sampler failing preflight → `resource_monitor_unavailable`; `launched=false`, no probe/pid, sentinel marker absent, synthetic marker processes 0 | same on Linux |
| Incomplete/missing/zero accounting while active | synthetic compiler child observed (`observedMarkers=2` each case) then whole tree aborted `resource_monitor_unavailable`, memoryTriggered false, marker scan 0 and pid gone | same on Linux (`observedMarkers=2` each case) |
| Existing controls preserved | diagnostic boundary results: sourceAt 167 ms, json 145 ms, result 148 ms, frame 159 ms, pressure `memory_limit_exceeded` 240 ms, CPU-limited 2,023 ms `SIGXCPU`, asyncStalled 4,146 ms `SIGXCPU`, standalone CPU 2,008 ms `SIG:24`, diagnostic under 122,617,856 B / over 435,208,192 B/176 ms / compiler 293,142,528 B processes 2/237 ms; real 30 s compile timeout 31,457 ms with 2 markers observed and cleaned; hc metadata-only verified 0.1.23 core `536a28d7…`, 36 methods, 5 templates, `metadataHello.boundedLineRejected=true`, `workerOutput={exercised:false,bounded:null}`, `launchedWorkers=0` | sourceAt 93 ms, json 87 ms, result 75 ms, frame 85 ms, pressure `memory_limit_exceeded` 136 ms, CPU-limited 1,996 ms exit 152, asyncStalled 2,355 ms exit 152, standalone CPU 2,000.6 ms `SIG:9`, diagnostic under 131,563,520 B / over 414,498,816 B/109 ms / compiler 300,363,776 B processes 4/90 ms; real 30 s compile timeout 30,182 ms with 2 markers observed and cleaned; isolated hc 0.1.23 core `b53c0405…`, 36 methods, 0 host templates, `metadataHello.boundedLineRejected=true`, `workerOutput={exercised:false,bounded:null}`, `launchedWorkers=0` |

**Round 4 commands and results (final tree, both hosts; no commit/stage/stash):**

macOS 27.0.1 arm64, Node v26.12.1:

```sh
npm test && npm run typecheck && ARGOS_V2_REQUIRE_HC=1 npx vitest run --config vitest.e2e.config.ts packages/core/test/e2e/v2/
# npm test: build ok; 161 test files / 1,820 tests passed (14.86 s)
# typecheck: tsc -b + all test graphs; svelte-check 0 errors / 0 warnings
# E2E: 5 files / 61 tests passed (104.94 s): startup 10, limits 15 (3 policy + 5 approved decision B + 6 sampled evidence + 1 hc), isolation 8, replay 8, transaction 20
npx vitest run --config vitest.e2e.config.ts packages/core/test/e2e/v2/limits-probe.test.ts -t "approved sampled workload-tree RSS admission" --reporter=verbose
# 5 passed | 10 skipped (15); approved compile+eval, threshold/+1, real excess kill/cleanup, unavailable/incomplete accounting
```

Ubuntu 24.04.5 LTS aarch64, Orb VM `argos-v2`, Node v26.12.1 (VM-local isolated hc trap):

```sh
tar cf - packages/core/test/e2e/v2 packages/core/test/durable/scripts.test.ts |   orb -m argos-v2 bash -ec 'set -eo pipefail; cd ~/argos; tar xf -; npm test && npm run typecheck'
# npm test: 161 files / 1,820 tests passed (8.74 s); typecheck passed; svelte-check 0 errors / 0 warnings
orb -m argos-v2 bash -ec 'set -eo pipefail
cd ~/argos
unset HC_SOCKET
export HOME=/home/dt XDG_RUNTIME_DIR=/home/dt/.local/run XDG_STATE_HOME=/home/dt/.local/state XDG_CONFIG_HOME=/home/dt/.config HC_SESSION=argos-v2-phase4 ARGOS_V2_REQUIRE_HC=1
cleanup() { /home/dt/.local/bin/hc server stop --json >/dev/null 2>&1 || true; }
trap cleanup EXIT
/home/dt/.local/bin/hc server start --json >/dev/null
npx vitest run --config vitest.e2e.config.ts packages/core/test/e2e/v2/'
# 5 files / 61 tests passed (68.91 s); required positive hc metadata-only branch PASS; isolated test core stopped by trap
```

**Remaining limitations (no hard cap claimed):** sampling is not an OS hard limit; measured peaks
above 256 MiB before the kill are expected (observed over-cap peaks ~311–336 MiB macOS /
~300–315 MiB Orb in round 4; diagnostic runs up to ~435/414 MiB), overshoot magnitude depends on
allocation rate, OS scheduling and sampling/kill time, and interval occurrence or bounded detection
latency is not guaranteed. The monitor addon, synthetic compiler fixture and ownership lock addon
are compiled at test runtime and not packaged (Phase 6 work). The Phase 1 helper still busy-polls
when waiting on async work, so the 2 s CPU limit bounds that case before the 5 s parent watchdog
(recorded above); production helper must replace the poll or accept that bound. The automated hc probe evidence
remains metadata-only: bounded 64-byte metadata hello parsing is verified, while `workerOutput` from
that probe was never exercised or measured (`workerOutput={exercised:false,bounded:null}`,
`launchedWorkers=0`). A separate manual controlled print-fixture smoke now verifies hc 0.1.23
identity/status and bounded `terminal.read` on isolated cores on both hosts (exact semantics and
limits recorded in the manual section above); it launches no external agent/uncontrolled worker and
does not substitute for Phase 10/11 real hc worker/adapter output proof. The isolated Linux hc
cores were started/stopped only in the VM's isolated environments; no host hc session/socket or host
installation was changed and no worker/agent was launched. Phase 4 is not locked by this record;
`Locked at` remains blank pending independent verification and operator approval.

### Pass/fail table (stop at go/no-go; no approvals invented)

**Phase 4 status under current operator decision B: revised gates PASS on both tested hosts
(evidence only; not locked/approved by this record, no hard cap claimed).** Round 3 decision-A hard
aggregate-RSS NO-GO is retained above as superseded history. The table records probe evidence and
honest limits; it grants no approval and invents no lock.

| Area | macOS | Linux Orb | Evidence / note |
|---|---|---|---|
| Isolation | **PASS** (8/8 Phase 1 E2E) | **PASS** (8/8) | OS confinement/probes from Phase 1; unchanged; resource monitor integration added and still green |
| Compiler | **PASS** | **PASS** | actual isolated compile 164/91 ms (approved) and 167/93 ms (diagnostic); 256 KiB boundary/+1; compiler child stats; **real 30 s timeout expiry 31,457/30,182 ms with observed grandchild existence before cleanup and zero marker processes after** |
| Replay | **PASS** (8/8 Phase 3 E2E) | **PASS** (8/8) | Phase 3 verified at `0769125` 2026-12-23 both hosts |
| Atomicity | **PASS** (20/20 Phase 2 E2E) | **PASS** (20/20) | Phase 2 verified at `4914031`; unchanged |
| Locking | **PASS** (10/10 startup probe) | **PASS** (10/10) | native addon fcntl lock held by owner process (no helper/Python); non-inheritance, helper kill does not release, missing addon fails closed, lock before DB/stale removal, 20 cold clients, SIGKILL recovery |
| Detached startup | **PASS** | **PASS** | parent exit, client group `SIGKILL`, detached `/dev/null` stdio, single monotonic 10 s readiness deadline with crossed-response refusal and no floor overshoot, slow winner, overlong path refusal, home-bound handshake, token secrecy and symlink-token refusal |
| Policy | **PASS** | **PASS** | strict validation, real-root containment, own-key role lookup denying inherited `constructor`/`toString`/etc., role/target, trust/write, voluntary-only, finite limits, ownership/permissions, reload/revocation, no project authority; contract updated for decision B |
| Resources | **PASS under decision B sampled monitor (not a hard cap; overshoot/latency limitations recorded)** | **PASS under decision B sampled monitor (same)** | 5 approved decision-B tests pass: positive compile+eval with policy-forced monitor/controls, threshold exact/+1, real excess kill of external-memory eval and 200 MiB compiler child with child observed/cleaned, unavailable accounting preflight refused zero launches, active incomplete/missing/zero accounting aborts tree; explicit hard-only refusal and policy-first checks retained; 6 sampled-evidence tests incl 2 CPU s / 5 s watchdog / real 30 s compile timeout preserved; round 3 A NO-GO retained historical; no hard cap claim |
| hc verification | **PASS** automated metadata-only (existing host live 0.1.23, required mode) + **PASS** manual bounded `terminal.read` smoke (isolated core) | **PASS** automated metadata-only (isolated VM-local 0.1.23, required mode, trap) + **PASS** manual bounded `terminal.read` smoke (isolated core) | Automated read-only `hello`/`server.status`/`templates.list` + 64-byte metadata-hello bounded rejection only (`workerOutput={exercised:false,bounded:null}`, `launchedWorkers=0`). Separate manual smoke on operator-provisioned hc 0.1.23 with fresh temp HOME/XDG, unique session/socket, controlled `/bin/sh` fixed print fixtures (3-line positive; 2000-line truncation): identity/status verified (fresh live/finished 0/0), `terminal.read` bounded at 120 screen lines + `lines` history with retained-history cap 1000 (max 1120 lines; `lines=0` 120, `lines=5` 125, `lines=999` 1119, `lines=1000` 1120 `complete:true`, `lines=1001`/`100000` same 1120 `complete:false`), invalid `lines` -> `invalid_params`, unknown terminal -> `not_found`, client cap 8 MiB; no external agent/uncontrolled worker; only created terminals removed; isolated core stopped/temp removed; no fake; required positive mode `ARGOS_V2_REQUIRE_HC=1` |

### Commands, OS, Node and results (2026-12-23, round 2 historical; round 3 historical; round 4 above)

Test-first failures observed while developing rounds 1–2 (then fixed; no assertion was weakened):
Phase 4 tests initially failed with missing probe modules; round 1 targeted failures were the
Linux `scripts.test.ts` receipt-tails `waitForReal` timeouts (fixed in round 1 by reading the
durable task record via `host.harness.commit(tx => tx.scanTasks({kind:"argos.script"}))` instead of
the live-only `inspect()` snapshot; round 2 left `scripts.test.ts` unchanged); round 1 mac
`limits-probe` wall control failed `evaluation_timeout` vs `evaluation_cpu_limit` until the
control disabled the CPU ceiling (round 2 removed that control and tests async stall under normal
CPU enforcement); Linux eval CPU kill arrived as shell exit 152 (`128+SIGXCPU`) and was mapped to
`evaluation_cpu_limit`; mac compile timeout hung to the 45 s parent watchdog until the sandbox
profile granted `signal (target children)`; Linux synthetic compiler shebang fixture returned
`EACCES` and was replaced with a native C fixture compiled at test time. Round 2 test-first red
check: the new inherited-role assertion failed against the old resolver (`constructor: expected
true to be false`); the first full mac E2E after native accounting refusal then showed 7 failures
from fast children whose root disappeared before the child exit event (`root process is not present
in the process snapshot`); adding the verified-exit 50 ms confirmation (distinguished from an
active zero-process/missing observation) made 56/56 pass without weakening any check.

macOS 27.0.1 arm64 (Apple clang 21.0.0), Node v26.12.1:

```sh
shasum -a 256 docs/argos-v2.md   # 9de6ab8a...fef14e (matches)
npm test                         # build ok; 161 test files / 1,820 tests passed (16.50 s)
npm run typecheck                # tsc -b + test graphs; svelte-check 0 errors / 0 warnings
ARGOS_V2_REQUIRE_HC=1 npx vitest run --config vitest.e2e.config.ts packages/core/test/e2e/v2/
# 5 files / 56 tests passed (96.98 s); startup 10/10; limits 10/10; isolation 8/8; replay 8/8; transaction 20/20
# verbose limits evidence (round 2 final): cpuLimited=2009ms/SIGXCPU asyncStalled=4402ms/SIGXCPU
# cpuOver primitive=2009.8ms/SIG:24 pressure=memory_limit_exceeded/214ms sourceAt=169ms
# total-rss under=82,329,600 B over=350,748,672 B/172ms compilerTree=336,871,424 B/processes 2/257ms
# native accounting: live=true invalid=false missingRoot=false/root_not_found zeroActive=resource_monitor_unavailable
# compile timeout expired 31,460ms; observedMarkerProcesses=2; peakProcessCount=3; child tree cleaned
# hc metadata-only verified 0.1.23 coreId 536a28d7... templateCount=5 metadataHello.boundedLineRejected=true
# workerOutput={exercised:false,bounded:null} launchedWorkers=0 (required positive branch)
ARGOS_V2_REQUIRE_HC=1 npx vitest run --config vitest.e2e.config.ts packages/core/test/e2e/v2/limits-probe.test.ts --reporter=verbose
# 10 passed (50.55 s) including live host hc 0.1.23
```

Ubuntu 24.04.5 LTS aarch64, Orb VM `argos-v2`, Node v26.12.1, gcc 13.3.0 (VM-only
`build-essential`), isolated hc 0.1.23:

```sh
git diff --check
tar cf - packages/core/test/e2e/v2 packages/core/test/durable/scripts.test.ts | \
  orb -m argos-v2 bash -ec 'cd ~/argos; tar xf -; npm test && npm run typecheck'
# npm test: 161/161 files, 1,820/1,820 tests passed (9.20 s); scripts.test.ts unchanged
# typecheck: tsc -b + test graphs; svelte-check 0 errors / 0 warnings

orb -m argos-v2 bash -ec 'set -eo pipefail
cd ~/argos
unset HC_SOCKET
export HOME=/home/dt XDG_RUNTIME_DIR=/home/dt/.local/run XDG_STATE_HOME=/home/dt/.local/state XDG_CONFIG_HOME=/home/dt/.config HC_SESSION=argos-v2-phase4 ARGOS_V2_REQUIRE_HC=1
cleanup() { /home/dt/.local/bin/hc server stop --json >/dev/null 2>&1 || true; }
trap cleanup EXIT
/home/dt/.local/bin/hc server start --json >/dev/null
npx vitest run --config vitest.e2e.config.ts packages/core/test/e2e/v2/'
# 5 files / 56 tests passed (65.62 s); startup 10/10; limits 10/10; iso/replay/transaction unchanged
# verbose limits evidence (round 2 final): cpuLimited=1997ms/exit 152 asyncStalled=2416ms/exit 152
# cpuOver primitive=2000.1ms/SIG:9 pressure=memory_limit_exceeded/127ms sourceAt=92ms
# total-rss under=87,584,768 B over=441,290,752 B/106ms compilerTree=300,277,760 B/processes 4/89ms
# native accounting: live=true invalid=false missingRoot=false/root_not_found zeroActive=resource_monitor_unavailable
# compile timeout expired 30,211ms; observedMarkerProcesses=2; peakProcessCount=5; child tree cleaned
# isolated hc metadata-only verified 0.1.23 coreId b53c04054939b22af077c041c425a89a templateCount=0 methods=36
# metadataHello.boundedLineRejected=true workerOutput={exercised:false,bounded:null} launchedWorkers=0
# after trap: no herdr-core process left (ps verified; isolated state dir remains, socket gone)
```

Deviations/caveats (round 2 final): the async-stall evaluation is bounded by the OS 2 s CPU limit
first because the Phase 1 helper's busy poll consumes CPU while waiting (macOS 4,402 ms `SIGXCPU`,
Linux 2,416 ms exit 152); the independent 5 s whole-eval parent watchdog is the backstop and was
not observed alone because CPU enforcement is active (no CPU-disabled wall claim). The synthetic
compiler fixture is per-OS (mac Node script, Linux native C compiled from stdin), and the test
asserts its grandchild existed before cleanup. The standalone CPU primitive positive/negative
control still uses Python and observes soft = hard = 2 s signals (`SIGXCPU`/24 macOS, `SIGKILL`/9
Linux), while the actual eval paths differ (mac `/bin/sh ulimit -t 2` `SIGXCPU`; Linux wrapper
`RLIMIT_CPU` 2 soft / 3 hard observed as shell exit 152). Round 3 (historical) superseded the
round-2 sampled-vs-hard choice with operator decision A (hard 256 MiB total-RSS ceiling; NO-GO, no
unprivileged hard mechanism proven), and round 4 superseded A with operator decision B (approved
sampled monitor, not a hard cap; see Round 4 above). Linux Orb
`build-essential` and the isolated hc
installation were performed only in the VM under `/home/dt` with the user's explicit approval, no
host/shared-mount change, no host `hc` session/socket change; the isolated hc command unsets
`HC_SOCKET` in the VM and uses `HC_SESSION=argos-v2-phase4` with the start/stop trap. The
`scripts.test.ts` round 1 fixture-only change (durable task scan replacing racy `inspect()`
polling, no assertion change) was preserved unchanged in round 2. No platform was removed, no
isolation weakened, no author API changed, and no approved default changed. Temp homes, temp
compiler/addon directories, marker processes, probe children and the isolated hc core were
cleaned; `git status` contains only the scoped files (untracked/modified, nothing staged; no
git writes/commits/branches).

### Probe API / constants summary (test-only, not production)

- `probes/native.c` (E2E-only N-API addon): `lockFcntl`/`unlockFcntl`,
  `lockFlock`/`unlockFlock` (both mark `FD_CLOEXEC`), `sampleProcessTree(rootPid)` returning
  `{ok:true, rssBytes, cpuMs, processCount}` only when the root is present and the selected tree's
  accounting is complete, or `{ok:false, error, code}` with `code` `root_not_found`,
  `accounting_unavailable` (Linux unreadable/malformed `/proc/<pid>/stat`, macOS failed
  `PROC_PIDTASKINFO` for a selected process, zero-process selected tree) or `invalid_argument`;
  from `/proc` on Linux or `libproc`/`taskinfo` plus `mach_timebase_info` on macOS; built with
  `buildNativeProbeAddon`. Round 4 updated only its header comment to state the sampler backs the
  operator-approved decision-B sampled total-RSS threshold monitor (not a hard cap; observed excess
  kills the tree; unavailable/incomplete accounting fails closed; no behavior change).
- `probes/owner.ts`: `PROTOCOL_MAJOR=1`, `MAX_FRAME_BYTES=1 MiB`, `READINESS_TIMEOUT_MS=10_000`,
  `IDLE_EXIT_MS=300_000`, file names (`owner.sock`, `token`, `owner.json`, `owner.lock`,
  `owner-ledger.jsonl`, `v2.sqlite`), `SELECTED_LOCK_MECHANISM="fcntl"`, `ownerPaths`,
  `maxSocketPathBytes` (`darwin:103`, `linux:107`), `validateSocketPath`,
  `acquireExclusiveLock` (native fd in owner; options `nativeAddonPath`), `tryOsLock`,
  `runLockMechanismComparison`, `createOwnerBarrierClient`, `startOwner`/`runOwnerMain` (private
  socket owner + `node:sqlite` admission/receipt table; ledger `locked` carries `lockOwnerPid` and
  `helperPid: null`). Round 2 `ensureToken` uses `lstatSync` so a live or dangling symlink token is
  refused `token_invalid` rather than replaced. No Python lock code remains.
- `probes/clients.ts`: same protocol/path/readiness constants, `clientPaths`, `maxSocketPathBytes`,
  `ensureDaemon`, `ownerCall`, `runClientMain` (detached candidate spawn with `stdio:"ignore"`,
  home-bound hello, 20-client/cold/exit/hold scenarios); propagates
  `ARGOS_V2_PROBE_NATIVE_ADDON` to candidates. Round 2 uses `process.hrtime.bigint` monotonic time
  for one absolute deadline across connect/response/retries, `Math.min(25, remaining)` retry sleep
  (no floor), a recheck before accepting a crossed `ok` response, and `readToken` via `lstatSync`
  returning `token_invalid` for a symlink/non-file and `token_missing` for absence.
- `probes/isolation.ts`: exports `WORKLOAD_MEMORY_LIMIT_BYTES = 256 MiB` (decision-B sampled
  threshold, not a hard cap), `EVAL_CPU_LIMIT_MS = 2000`, `EVAL_PARENT_WATCHDOG_MS = 5000`,
  `RESOURCE_SAMPLE_INTERVAL_MS = 20`, `HARD_TREE_RSS_CAP_REFUSAL_CODE =
  "hard_tree_rss_cap_unsupported"`, `HardTreeRssCapability`, `probeHardTreeRssCapability` (returns
  `supported: false` with platform reason on darwin/linux/other; retained for explicit hard-only
  requirements), `IsolatedProbeOptions.requireHardTreeRssCap` (explicit hard-only gate refusing
  before resolving primitives/monitors/spawn in `runIsolatedProbe` and `runOversizedFrameProbe`;
  approved decision-B launch does not set it), round 4
  `preflightWorkloadRssMonitor({nativeAddonPath?})` (build/load sampler and sample live process
  tree; `resource_monitor_unavailable` on failure, no workload launch),
  `buildNativeProbeAddon`, `cleanupNativeProbeAddonCache`, `NativeAddonApi` (sample union includes
  optional `code`), `ProbeResourceMetrics` (`peakTreeRssBytes`, `peakTreeCpuMs`,
  `peakProcessCount`, `samples`, `memoryLimitTriggered`, `cpuLimitMs`, `cpuLimitTriggered`,
  `monitor: "native-sampled-process-tree"`), `IsolatedProbeOptions` additions (`memoryLimitBytes`,
  `sampleIntervalMs`, `evalCpuLimitMs`, `nativeAddonPath`, `syntheticCompiler` incl round 4
  `delayMs` 0..10000, `requireHardTreeRssCap`), plus compile/eval/capability probes. Monitor logic
  fails closed on sampler `ok:false` other than verified exit, malformed snapshots, zero-process
  `ok` snapshots while root is active, and thrown sampler exceptions; treats native
  `root_not_found` as verified exit only when child exit is observed/ESRCH (50 ms confirmation
  window); eval parent watchdog defaults to 5 s and clamps larger eval overrides. Errors:
  `memory_limit_exceeded` (observed excess kills tree), `evaluation_cpu_limit`,
  `resource_monitor_unavailable` (preflight or active incomplete/missing accounting),
  `resource_limit_unavailable` (exit 125 fail-closed launcher).- `probes/limits.ts`: `POLICY_VERSION=1`, `POLICY_FILE_NAME="policy.json"`,
  `POLICY_MAX_BYTES=65,536`, `LIMIT_CEILINGS`/`PROPOSED_LIMITS`, `APPROVED_DEFAULTS`,
  `TERMINAL_FAILURE_RESERVE_BYTES=4,096`, `TERMINAL_FAILURE_RESERVE_EVENTS=1`, `validatePolicy`,
  `loadPolicy`/`loadPolicyFromFile`, `authorizeProject`, `resolveRoleGrant` (own-key lookup on a
  null-prototype map), `checkCurrentGrant`, `narrowLimits`, `defaultPolicy`, `createFakeClock`,
  `createHomeBudget`, `createRunBudget`, `canonicalBytes`, `makePaddedSource`,
  `makeJsonValueWithBytes`, `exactResultBlobLength`, `padCompileRequestToFrameBytes`,
  `makeReplayDocumentWithBytes`, `makeTerminalFailureWithBytes`, `makeSchemaOfDepth`,
  `makeWideSchema`, `checkSchemaBudget`, `LIMITS_SDK_RUNTIME_SOURCE`,
  `LIMITS_WORKFLOW_SOURCES` (`loop`, `parallel`, `nested`, `allocate`, `jsonValue`,
  `resultBlob`, `infiniteLoop`, `asyncStall`, `externalMemory`), `compileLimitsWorkflow`,
  `evaluateLimitsWorkflow`, `measureCpuLimit`, `HC_REQUIRE_VERIFIED_ENV="ARGOS_V2_REQUIRE_HC"`,
  `hcEvidenceRequirementSatisfied`, `HcVerification` with separate
  `metadataHello`/`clientDefaultMaxLineBytes`/`workerOutput`, and `verifyHcReadOnly`. Round 4 adds
  `ApprovedExecutionTestHooks` (`monitorAddonPath`, `launchSentinelPath`, E2E-only),
  `ApprovedRssMonitor`, `ApprovedExecutionRequest` (`requireHardTreeRssCap?`, `testOnly?`),
  `ApprovedExecutionAdmission.monitor`, `ApprovedExecutionAdmission`,
  `ApprovedAdmissionResult`, `admitApprovedExecution` (policy first, explicit hard-only refusal,
  monitor preflight, `resource_monitor_unavailable` zero-launch refusal), `ApprovedLaunchResult`,
  `runApprovedLimitsProbe` (forces policy threshold/interval/eval CPU/wall, ignores ordinary caller
  weakening options, no unmonitored fallback), `compileApprovedLimitsWorkflow`,
  `evaluateApprovedLimitsWorkflow`, and re-exports `HARD_TREE_RSS_CAP_REFUSAL_CODE`.
  `helperMemoryBytes` is the decision-B sampled threshold (not a hard cap); the historical A
  hard-ceiling refusal remains only for explicit `requireHardTreeRssCap`.
- `startup-probe.test.ts`: 10 tests (native lock comparison, lock-before-storage/stale removal,
  20 cold clients, slow winner/10 s readiness, detached startup, SIGKILL recovery, helper-kill /
  missing-addon fail-closed, overlong path/handshake/token, monotonic crossed-response readiness,
  owner/client symlink-token refusal); `limits-probe.test.ts`: round 4 has 15 tests (policy 3,
  approved sampled-monitor decision B 5, sampled resource-limit evidence 6, hc 1) including
  positive approved compile+eval, policy-first/hard-only refusal, threshold/+1, real excess tree
  kill with child observed/cleaned, preflight unavailable zero launch, active incomplete/missing/
  zero accounting abort, preserved CPU/wall/compile/byte/budget controls, and required-positive hc
  metadata-only evidence with actual worker output explicitly unverified.

### Security review (input handling, secrets, IPC, authority, subprocess, install)

- **Input handling:** strict absolute/NUL-free home paths, realpath containment, symlink refusal for
  policy/home/token/endpoint (round 2 also refuses live and dangling symlink tokens in owner and
  client token lookup and never replaces them), bounded socket path bytes, strict home-bound hello
  before any method, one monotonic absolute readiness deadline across connect/response/retries with
  recheck before accepting a crossed response, 1 MiB length-prefixed frames rejected before payload
  buffering, finite JSON canonicalization for admission payloads capped at 64 KiB, strict policy
  schema with unknown-key rejection and own-key role lookup denying inherited `constructor`/`toString`
  names, 64 KiB policy file cap, finite positive-integer limits with ceiling/narrowing checks,
  replay/event/schema byte sizing rejects rather than truncates. Native sampler/ownership arguments
  are integer fds/pids; synthetic compiler marker is constrained to `[A-Za-z0-9._-]{1,80}` and
  embedded safely; sampler preflight failures and incomplete accounting fail closed rather than
  reporting zero. Round 4 approved admission validates policy before monitor preflight, refuses
  unavailable accounting before launch, forces the policy monitor threshold/interval/CPU/wall
  controls (ordinary caller options ignored), and exposes test-only fault hooks only under
  `testOnly` in the E2E probe.
- **Secrets/authority:** only synthetic tokens and paths in tests; no real credential or v1 state
  read/written. Token is 32 random bytes hex, file `0600`, SHA-256 + `timingSafeEqual` handshake,
  never passed on argv, never in metadata/ledger/responses/stderr; metadata/ledger omit token.
  Operator policy is the sole authority (home-only, no project/workflow grant), mandatory approvals
  and untrusted workers are refused; current revocation overrides frozen grants; PID metadata is
  diagnostic only. Ownership lock lives only in the owner process; no helper death can free it.
- **IPC/process:** private Unix socket `0600` inside `0700` home, protocol major + home identity +
  token check before any operation, refusals close only the peer and never replace metadata or
  spawn a competing owner; detached owner uses `stdio:"ignore"` and `detached:true`; stale
  socket/metadata removal occurs only after the OS lock is held. Test worker child is spawned only
  to prove lock non-inheritance/helper-kill containment; no real hc/Paseo/Rex worker or real agent
  was launched. Round 4's approved path executes real compiler/evaluator children under the
  policy-forced sampled monitor, kills the whole tree on observed excess, and aborts it on
  incomplete/missing accounting; no user/real worker was launched and no unmonitored fallback
  exists. The native addon is compiled from repo-local `probes/native.c` with cc and loaded only by
  probe tests; it opens only the supplied lock fd/path and reads process metadata
  (`/proc`/`libproc` RSS/CPU/ppid), never credentials. The process-tree sampler only reads
  RSS/CPU/pids/ppids; no process contents, paths or secrets are logged. Child cleanup kills the
  process group, plus marker scans in tests; the compile-timeout test verifies the grandchild
  existed before cleanup.
- **Install/network (VM only):** Orb `build-essential` came from the official Ubuntu repositories
  with the user's approval. The isolated hc binary came from
  `https://releases.herdr.dev/core/0.1.23/herdr-core-linux-aarch64.tar.gz` after checking the
  official manifest URL prefix and verifying SHA-256
  `7ea2d4a3ed1d5b8b93331f72666aabf6e219dc73c1791a84ab4ff4a6ef93483d`; no remote install script was
  piped or executed, tarball listing was inspected, extraction targeted a VM-local path under
  `/home/dt`, and no host/shared-mount install or existing hc change occurred. The isolated core
  used a separate `HC_SESSION=argos-v2-phase4` with `HC_SOCKET` unset, runtime/state/config roots
  under `/home/dt`, and was stopped by the command trap; the read-only probe calls only `hello`,
  `server.status`, `templates.list` and one 64-byte-capped raw metadata line, never launching a
  terminal/worker or reading worker output. The verified download cache was removed after
  installation; no host hc session/socket was changed.
- **No production change:** no new production subprocess, network, deserialization or dependency
  surface was introduced; all probe code is E2E-only and outside the shipped package graph. Round 4
  policy admission validates the operator policy before monitor preflight, admits execution only
  under the policy-forced sampled monitor (no unmonitored fallback or caller override), refuses
  unavailable accounting before launch (`resource_monitor_unavailable`, zero launches), and aborts
  the tree on active incomplete/missing accounting; explicit hard-only requirements still refuse
  `hard_tree_rss_cap_unsupported`. Its independent zero-launch sentinel is a test-only executable
  that would write a temp marker file if ever invoked, and the marker stayed absent with no child
  pid/marker process. No root, privilege change, host setup, platform removal, microVM or hc change
  was performed; the sampled monitor is approved enforcement under decision B but is not claimed as
  a hard cap.

### Open decisions carried to approval / Phase 5 (no invented approvals)

1. **Lock helper packaging (probe resolved):** ownership no longer depends on Python; the probe
   proves the fcntl primitive through a compiled native addon held in the owner process
   (`probes/native.c`, compiled at test runtime with cc and Node-API headers). Production still
   needs to package its own lock asset; no new dependency was added in Phase 4.
2. **OS resource integration (round 4 decision B recorded — sampled aggregate RSS monitor, not
   a hard cap):** the operator superseded round 3 decision A (hard 256 MiB aggregate ceiling;
   unprivileged mechanism not proven -> historical NO-GO retained above) and approved a sampled
   256 MiB total-RSS monitor across the compiler/evaluator and every descendant, killing the whole
   tree on observed excess and failing closed when accounting is unavailable (before launch,
   zero launches) or incomplete/missing while active. Transient overshoot and non-guaranteed
   polling latency are accepted limitations; no hard cap is claimed. Approved compile+eval,
   threshold exact/+1, real excess kill with child observed/cleaned, policy-first checks, explicit
   hard-only refusal, and preserved 2 s CPU / 5 s wall / 30 s compile controls pass on both hosts.
   Remaining work before Phase 6 production: ship/package the native lock and monitor addon assets
   (currently compiled at test runtime), decide whether to replace the Phase 1 helper busy-poll
   wall caveat, and retain the sampled-not-hard-cap limitation in production policy documentation.
3. **Compile-timeout expiry (probe resolved):** the real 30 s timeout is empirically expired by
   a deterministic benign synthetic fixture on both OS (round 4: 31,457 ms macOS / 30,182 ms Orb);
   the test observes the grandchild process exists before cleanup and the marker scan confirms it
   is gone afterwards, with a healthy control.
4. **Linux hc prerequisite (resolved for metadata evidence and manual terminal smoke; real hc
   worker output NOT verified in Phase 4):** isolated official hc 0.1.23 was provisioned VM-locally
   under `/home/dt` with verified distribution and used metadata-only read-only calls; the
   automated probe still reports `workerOutput={exercised:false,bounded:null}`, `launchedWorkers=0`.
   A separate manual smoke on both hosts additionally verified identity/status and bounded
   `terminal.read` using controlled fixed synthetic print fixtures on isolated cores, with no
   external agent/uncontrolled worker; exact semantics/limits are recorded in the manual section
   above. It remains an explicitly required operator-provisioned prerequisite
   (`ARGOS_V2_REQUIRE_HC=1` fails a missing prerequisite) for future real-adapter phases; real hc
   worker/agent structured-output proof remains Phase 10/11 work.
5. **Script-test fixture race (resolved round 1, unchanged rounds 2–4):** the Orb `npm test`
   failures in `packages/core/test/durable/scripts.test.ts` were a proven fixture race (live-only
   `inspect()` poll vs a fast script settling first), fixed inside the test fixture by scanning
   durable task records; assertions were not relaxed and no sleeps were added. Rounds 3–4 left
   `scripts.test.ts` unchanged; Linux `npm test` passes 1,820/1,820.
6. **Status and recommendation:** **revised Phase 4 gates PASS on both tested hosts under
   operator decision B (sampled 256 MiB workload-tree RSS monitor; not a hard cap).** Round 3
   decision A NO-GO is retained in this record as superseded history. The operator approved
   continuing to Phase 5 after independent verification of the revised gates on both platforms; no
   production cutover is implied, and this implementation record does not lock the phase or claim
   independent verification already performed. `Locked at` remains blank; nothing is staged or
   committed. Carry forward limitations: sampling overshoot and non-guaranteed polling latency (no
   hard cap), runtime-built native lock/monitor assets to package in Phase 6, Phase 1 helper
   busy-poll wall caveat, automated hc worker-output bounds still unverified
   (`workerOutput={exercised:false,bounded:null}`; 64-byte metadata hello only), partially addressed
   by the separate manual bounded `terminal.read` smoke on controlled print fixtures (max 1120
   lines, no external agent/uncontrolled worker) while real hc worker/agent structured-output proof
   remains Phase 10/11 work, and production policy/limit packaging.
