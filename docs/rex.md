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
a sweep failure never fails a launch. A `file`-mode agent with no `home` (a hand-built executor in a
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

The verified wire contract, the security posture, and the limitations are recorded in Phase 6 of
the Rex executor plan.
