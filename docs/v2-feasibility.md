# Argos v2 Phase 1 feasibility record — isolated compilation and evaluation

Date: 2026-12-23
Status: **evidence complete on the two tested hosts; Phase 1 is open (not locked); no production dependency or CLI exists.**
Baseline: branch `feat/argos-v2` at `99697c21193780df7f379ed5e53dc1ccfd960383`.
Approved spec: `docs/argos-v2.md`, SHA-256 `9de6ab8a6db713d044bb5051aed597d649ff5c909debdb1653b14e7234fef14e` (matches the plan).

Phase 1 verified: commit `714c34b`, 2026-12-23 (macOS 27.0.1 arm64 and Ubuntu 24.04.5 aarch64 Orb `argos-v2`, Node v26.12.1; 8/8 Phase 1 E2E tests passed on both hosts).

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
Status: **evidence complete on macOS and Linux; Phase 3 remains open in the plan pending approval.**
Baseline: `4914031` (Phase 2) on the clean execution checkout; approved spec SHA-256
`9de6ab8a6db713d044bb5051aed597d649ff5c909debdb1653b14e7234fef14e` matched before implementation.

Scope: created only `packages/core/test/e2e/v2/replay-probe.test.ts`,
`packages/core/test/e2e/v2/probes/replay.ts`, and
`packages/core/test/e2e/v2/probes/branch-cases.ts`; modified only this record. No production source,
manifest, lockfile, dependency, CLI, SDK, v1 state, external executor, or later-phase change was made.
Every run uses an isolated temp home (`0700`), a fresh SQLite store and an independent JSON launch
ledger; every owner/helper process and temporary home is cleaned up in `afterEach`. No secrets or
credentials are used.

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
