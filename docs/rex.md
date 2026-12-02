# Rex agents

`argos serve` can run a playbook's steps on **Rex** (`executor: rex`) beside Paseo and herdr-core.
Rex is a terminal host with no template roster, so Argos supplies the missing half: an
**agent definition** is the program a `rex/<name>` target starts.

```yaml
# .argos/playbooks/review.yaml
executor: rex
steps:
  - id: draft
    agent: { provider: rex, model: claude } # → the rex/claude target below
    prompt: "Review {{ inputs.issue }}"
```

A run resolves its executor once and freezes it, so every step of that run launches on Rex; an
agent that is not installed is refused as `model_unavailable` (naming `rex/<name>`) before any task,
index entry, or worktree exists.

## The definition file

```
$ARGOS_HOME/rex/agents/<name>.json        # 0600; <name> is the target's second half
```

```json
{
  "argv": ["node", "/Users/me/bin/claude-step.mjs"],
  "cwd": "/Users/me/work/api",
  "input": "file",
  "promptArg": "--prompt-file"
}
```

| Field | Required | Rule |
|---|---|---|
| `argv` | yes | the program and its arguments, never a shell line. Non-empty, every element a non-empty string, `argv[0]` resolvable (see below) |
| `cwd` | no | absolute path; absent means the step's own working directory (the run cwd, or its worktree) |
| `input` | no | `terminal` (default) or `file` — how the prompt reaches the program, below |
| `promptArg` | with `input: file` | the flag the adapter appends **with the path as the next element**; refused without it, unused otherwise. Do not also put it in `argv` — the adapter adds it, so the flag would appear twice |

The name comes from the **file name**, never from a field inside the file: `claude.json` is
`rex/claude`. A name is `^[a-z0-9][a-z0-9_-]{0,31}$` (the safe subset herdr-core names use), so it
can never be a path.

`argv[0]` must resolve to an executable regular file **today**: an absolute or `./`-relative value
is checked as a path, a bare name is looked up on `PATH`. The check is a validation, not a
guarantee — the definition is re-read at every launch, so a program moved after `add` shows up as
`executable: false` in `argos rex agents ls` (the run itself fails when the terminal cannot start
it).

A malformed file is never fatal: the running server reports it in `GET /info`'s roster as absent,
and `ls` prints it with its reason and no definition. The rest of the agents keep working.

## `argos rex agents`

Offline: `node:fs` only — no server, no socket, no SQLite, no spawned process. `add` and `rm` print
a restart hint because the running server reads the directory once at startup.

```sh
argos rex agents add claude --argv '["node","/Users/me/bin/claude-step.mjs"]'
argos rex agents add claude --argv '["node","/Users/me/bin/claude-step.mjs"]' \
  --input file --prompt-arg=--prompt-file
argos rex agents ls [--json]
argos rex agents rm claude [--dry-run] [--json]
```

- `--home <dir>` overrides `$ARGOS_HOME` (else `$ARGOS_HOME`, else `~/.argos`). Nothing outside
  `<home>/rex/agents/` is touched: no `argos.sqlite`, no `token`, no `serve.pid`.
- `--dry-run` prints the plan and writes nothing at all — not even the directory.
- An existing definition is refused with `agent_exists` unless `--force`; a write is atomic (a
  sibling temp file, then `rename`) with mode `0600`, and the directory is created `0700`.
- A flag value that starts with `--` needs the `=` form (`--prompt-arg=--prompt-file`): the parser
  would otherwise read it as a second flag.
- Exit codes: `0` ok, `1` usage (unknown command/flag, missing `--argv`), `2` refusal —
  `agent_invalid` (a name, `--argv`, `--cwd`, `--input`, or `--prompt-arg` the rules above reject, or
  an `argv[0]` that does not resolve), `agent_exists`, `agent_unknown`.
- `ls --json` is `{home, agents:[{name, argv, cwd?, input, promptArg?, executable, source}]}`; a
  definition that cannot be read appears in the same list with `file` + `error` and no `argv`.
  `add --json` is `{home, path, dryRun, agent}`, `rm --json` is
  `{home, name, path, dryRun, removed}`. A `--json` refusal is `{error:{code, message}}`.

`input` is per agent because the two modes trade determinism for cleanliness:

- `terminal` (default) — the rendered prompt is typed into the terminal when the block is created.
  It depends on how the program reads its tty.
- `file` — the prompt is written to a private file and `promptArg` is appended to the argv, for
  programs that take a prompt file (`--prompt-file`).

Neither mode puts the prompt in a log, the database, the run record, or an attempt `detail`; the
only thing an attempt may name is the prompt file's **path**. The exact rules are below.

## Prompt delivery

One function in `src/rex/agent-step.ts` (`deliverPrompt`) owns both modes. What the adapter knows
comes from the program's own report, exactly as `hc` uses `turn === 0`; nothing about delivery is
written to a checkpoint.

**`terminal` mode.** The rendered prompt goes into `options.initial_input` at creation,
**byte-identical**: no trailing newline, no marker, no prefix. Rex accepts it in the same
`session.new_block` call that creates the block, so there is no window in which a block exists and
its prompt does not.

The fallback is `com.superlogical.terminal.write {data}`, and the adapter sends it **at most once
per block per `argos serve` lifetime**, only to a block whose delivery it cannot prove — an adopted
block, i.e. one an earlier lifetime created. A status poll therefore stays the two calls described
below, plus this one write at most once in the block's life:

| Situation | Writes |
|---|---|
| This lifetime created the block with `initial_input` | none, ever |
| The program has settled (`state` `done`/`error`, or a `last_exit`) | none |
| `input: "file"`, or an empty rendered prompt | none |
| Adopted block, program reports `idle` | one, on that first `idle` poll |
| Adopted block, program never reports `idle` | one, on the first poll after a **two-poll** grace |

The grace is two polls (~6 s at the default 3 s `pollMs`; the write lands on the third poll, ~9 s).
It exists because `com.superlogical.terminal.write` has **no** `if: idle` guard, so waiting for the
program's own `idle` report is the only protection against typing into a program that is still
starting — and two polls is about one boot.

**What a restart does.** The spec's intent is "a restart never re-sends", and for a block whose
program took its prompt that is what happens: `initial_input` arrived with the creation, so the
program is `working`, and the write never fires. But Rex reports **no delivery counter**, so an
adapter lifetime that adopts a block cannot tell "delivered, now idle" from "never delivered, idle".
The rule above therefore writes once to an adopted block that is (or stays) `idle` for the grace —
the honest consequence is one possible duplicate prompt after a restart, never a dropped one. A
program that finishes before the first poll of the new lifetime never receives a write.

**`file` mode.** The rendered prompt is written to:

```
$ARGOS_HOME/rex/prompts/<runId>.<stepId>.<attempt>.txt     # 0600, in a 0700 directory
```

and `promptArg` is appended to the argv **followed by the path as its own element**
(`["--prompt-file", "/…/01ARZ3NDEKTSV4RRFFQ69G5FAV.build.1.txt"]`, never `--prompt-file=…`). The
file is written atomically (a sibling temp file, `chmod` `0600`, then `rename`) so the program can
never read a half-written prompt, and the mode is set explicitly because `writeFileSync`'s `mode`
governs a new file only through the umask.

The resolved path — never the text — is named in the attempt's `detail` (`prompt file <path>`) on
the block's next poll. The file is removed by `collect`, which covers success, failure, an
`invalid_output` retry, and the `step_timeout` collection. **A cancelled run never reaches
`collect`** (the durable cancel path has no executor hook), so its file stays until the next launch's
sweep: every launch removes `*.txt` files in `<home>/rex/prompts` older than 24 h, best effort, and
a sweep failure never fails a launch. An interrupted write leaves a `<name>.txt.argos-tmp-<pid>-<n>
sibling behind instead, so the sweep matches that shape too (it holds a prompt either way). A
`file`-mode agent with no `home` (a hand-built executor in a
test) is refused with `step_failed` naming the agent, before any block is created.

## Measured on `0.1.0-preview.25`

Verified against a live server (`api_revision` 24). These are observations, not expectations, and
they are the reason for three decisions in the adapter:

- **`shell: ""` is required, never `"none"`.** With `"none"`, a command that exited `7` and
  printed a `Last login:` banner reported `last_exit.exit_code = 0` — the exit code is lost, and the
  banner lands in the screen an adopted attempt is read from. The adapter always sends the empty
  string.
- **`idempotency_key` does not deduplicate.** Two back-to-back identical `session.new_block` calls
  with the same key created two blocks. The adapter still sends the attempt's request id (defence in
  depth: a future server-side fix costs nothing and is not blocked by us) but **never relies on it**
  — the label scan before every create is the only deduplication.
- **`com.superlogical.terminal.write` has no `if: idle` guard.** It types whatever it is given into
  the program's input verbatim, so the adapter gates the one fallback write on the program's own
  status report (and the two-poll grace) rather than sending it eagerly.

## The wire contract

Verified against a live server (`rex_version` `0.1.0-preview.25`, `api_revision` 24). Argos speaks
one connection, `GET /api/control` as a WebSocket with `Sec-WebSocket-Protocol: rex.control.v1`, and
nothing else — no `rex` process is ever spawned and no Rex configuration or state file is read.

```text
→ GET /api/control        (WebSocket upgrade, Sec-WebSocket-Protocol: rex.control.v1)
→ {"type":"hello","api_revision":24}
← {"type":"welcome","protocol":"rex.control.v1","api_revision":24,
   "api_server_revision":24,"limits":{"max_message_bytes":1048576},
   "client":{"id":"…","reconnect_token":"…"}}
→ {"type":"request","id":"1","method":"session.new_block","payload":{…}}
← {"type":"response","id":"1","seq":0,"payload":{…}}
← {"type":"response","id":"2","seq":1,"error":{"code":"not_found","message":"…"}}
```

- **The envelope.** `hello` asks for the newest revision the client was built for; `welcome` answers
  the negotiated `api_revision` (the revision every later message on this connection uses), the
  server's own newest (`api_server_revision`), and the connection limits. `request`/`response` are
  correlated by `id`; `seq` is the server's per-connection sequence number and is ignored by the
  client beyond parsing. Frames above `limits.max_message_bytes` are refused client-side; a
  `welcome` that advertises no limit (an absent `limits` block, or a non-finite/non-positive value)
  is bounded by Argos' own `REX_DEFAULT_MAX_MESSAGE_BYTES`, never by a `0`-byte cap.
- **The range.** `api_revision` **1–24** is what this adapter was built for. Anything else (or a
  `welcome` that never arrives, or a different `protocol`) is `executor_unavailable` at probe time,
  naming both revisions — `argos serve` starts without `rex` rather than failing inside a step.
- **The reconnect token never crosses the port.** `client.ts` drops it; v1 has no reconnect logic
  (each poll re-reads state), and a secret no caller ever sees cannot be logged or checkpointed.
- **`GET /api/help` is the capability document.** It is plain HTTP and returns the same
  method/block-type listing `rex api list` prints, with an `http` field naming `/api/control`,
  `/api/data`, and `/llms.txt`, so capability discovery needs no socket protocol at all.

The methods Argos calls, and what each one is for:

| Argos need | Rex call | Note |
|---|---|---|
| reachability, version | `hello` (welcome), `server.version`, `server.status` | probed once at `argos serve` start, 5 s per call |
| the reusable session | `session.list`, `session.create` | one session labelled `argos`, created only when none exists, never destroyed |
| adoption | `session.list` → `session.attach` → `session.list_blocks` | attach is required for `list_blocks`; exactly one label must match |
| launch | `session.new_block` | flavor `com.superlogical.terminal.shell`, detached, `options` below |
| prompt fallback | `com.superlogical.terminal.write` | at most once per block per server lifetime |
| status | `com.superlogical.terminal.program_status` + `com.superlogical.terminal.process` | exactly two calls per poll tick |
| output | `com.superlogical.terminal.format` (`text`, trimmed) | read once at settle, only when the step declares `outputs` |
| cleanup | `block.close` | one call per settled attempt, best effort |

`session.new_block` options, as Argos sends them:

```json
{
  "shell": "",
  "command": ["node", "/Users/me/bin/claude-step.mjs"],
  "cwd": "/Users/me/work/api",
  "exit": { "on_completion": false },
  "initial_input": "<the rendered prompt, terminal mode only>"
}
```

`idempotency_key` carries the attempt's request id (`argos:<runId>:<stepId>:<attempt>`) as defence
in depth; see the measurements below for why nothing relies on it.

## Security posture

- **Same-user trust, like the hc socket.** The control socket is `0600`/peer-credentialed, and the
  `unix://`, `npipe://`, `tcp://`, and `https://` forms are exactly as exposed as the address you
  give them. Whoever can reach it can drive your Rex terminals — including a `tcp://` endpoint bound
  to a non-loopback address. Argos adds no credential of its own, stores none, and never writes the
  resolved endpoint into a log: a failed probe is reported by its errno, or by Rex's own revision
  sentence, never by the path.
- **Detached blocks only.** A launch never creates a window, never changes the operator's layout, and
  never takes focus; a scheduled 03:00 run does not open a tab.
- **Login-shell environment.** `shell: ""` means the program runs through your shell, so its startup
  files apply: `PATH`, prompts, and anything your profile exports are visible to the program. Argos
  forwards no environment value and stores none.
- **There is no `env:` channel.** A step's `env:` grants are an `argos.script` feature; a Rex program
  never receives one. So a name Argos would refuse to hand a script (an `ARGOS_*` value, a token in
  your environment) can still be visible to a Rex agent if — and only if — your own shell exports it.
  Your shell setup is the boundary.
- **No prompt, screen, or transcript reaches Argos.** The prompt goes into `initial_input`, one
  `terminal.write`, or a `0600` prompt file; the run record, `/info`, and the logs carry only a
  target, a block id, an exit code, and Rex's own short status line.

## Pointing `ARGOS_REX_SERVER` at a server

The endpoint is resolved in this order: `ARGOS_REX_SERVER`, then `REX_SERVER` (what Rex sets in the
terminals it starts), then the platform default (`$XDG_RUNTIME_DIR/rex/server.sock`, the macOS
application-support path, the Windows named pipe). A malformed value is `executor_unreachable`, never
reinterpreted as a different transport. `src/rex/client.ts` is the only reader.

```sh
# A Unix socket at a non-default path (percent-escapes are decoded once).
ARGOS_REX_SERVER=unix:///var/run/rex/server.sock argos serve

# A TCP endpoint (Rex started with a network listener); loopback unless you mean it.
ARGOS_REX_SERVER=tcp://127.0.0.1:7878 argos serve

# A server on another machine through an SSH local forward:
#   ssh -N -L 7878:127.0.0.1:7878 me@build-host
ARGOS_REX_SERVER=tcp://127.0.0.1:7878 argos serve

# An `http(s)://` front end: the client upgrades it to the same WebSocket. (`ws://`/`wss://`
# are not accepted spellings — use `http(s)://`; the control path is fixed and may not be given.)
ARGOS_REX_SERVER=https://rex.internal.example argos serve
```

`ssh://` and `tailnet-serve://` hosts are not implemented in this iteration: forward the port
yourself (as above) and give Argos the `tcp://` address it created.

## Smoke run

On a machine with Rex (the same idea as the `smoke` run in [`hc-templates.md`](hc-templates.md)):

```sh
# 1. Install an agent definition. A flag value that starts with `--` needs the `=` form.
argos rex agents add claude \
  --argv '["node","/abs/path/to/claude-step.mjs"]' \
  --input file --prompt-arg=--prompt-file

# 2. Prove the file and the catalog agree, without a server.
argos rex agents ls

# 3. Start the server (it reads the directory once, so restart after any edit) and run one step.
argos serve
argos run smoke --cwd /path/to/repo --executor rex
argos status <runId>          # the step, its attempt, and the terminal's exit code
```

A playbook for it:

```yaml
title: rex smoke
executor: rex
steps:
  - id: hello
    agent: { provider: rex, model: claude }
    prompt: "Print the single word: ready"
    timeout: 2m
```

The step settles from the program's own status report (`done`/`error`) or its exit code: a program
that does neither runs to its `timeout`. Open your Rex app while it runs — the work shows up there
as a detached block labelled `argos-<runId>-<stepId>-<attempt>-<digest>`.

## Limitations

- **Label-only adoption.** Rex has no key/value labels and no server-side filter, and the measured
  `idempotency_key` does not deduplicate. Adoption is one scan matching one label; an unreadable scan
  or two matches is `launch_uncertain` (never a blind relaunch), and a label match whose cwd/argv
  differ is adopted anyway with the mismatch in the attempt `detail`. The crash window is therefore
  weaker than on `hc`.
- **Completion is program-reported.** A program that never reports status and never exits runs to its
  step deadline and fails `step_timeout`. A `blocked` program is reported as `running` with a
  `blocked: <msg>` detail, never as an Argos gate.
- **No counters.** Rex reports no provider counters, so `usage`/COST stays absent and nothing is
  estimated.
- **Login-shell environment, no `env:` channel.** See the security posture above: the playbook's
  `env:` grants cannot reach a Rex program, and the operator's own shell exports can.
- **`shell: ""`, never `"none"`.** A one-line decision with a measured reason (above); there is no
  option to change it.
- **A cancelled run's prompt file is swept, not deleted.** `collect` removes a `file`-mode prompt,
  but a cancelled run never reaches `collect`; the file waits for the next launch's 24 h sweep.
- **A rex run must pin `executor: rex`.** The server default is `hc` (else `paseo`), so a playbook
  without an executor key and a `rex/<name>` target is `model_unavailable` before any task.
- **Windows named pipes and a native Windows agent argv are untested** in this iteration; the
  `npipe://` form is parsed and resolved, but the verified runs were macOS/Linux.

**Test-only fake, never real work.** `ARGOS_FAKE_EXECUTOR=rex` registers a deterministic, file-backed
port instead of a real server: `fake-rex.json` is the snapshot, `fake-rex-launches.jsonl` the
append-only `session.new_block` ledger, and `ARGOS_FAKE_REX_BLOCK_STEP` /
`ARGOS_FAKE_REX_RELEASE_FILE` hold one step's block `working` for a kill/restart test. It opens no
socket and spawns no program. `ARGOS_FAKE_REX_DIR` moves its state; `ARGOS_FAKE_EXECUTOR=rex`
registers exactly that one fake, so `hc` is absent and `paseo` is the default in that mode.
