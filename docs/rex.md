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
  "argv": ["node", "/Users/me/bin/claude-step.mjs", "--prompt-file"],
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
| `promptArg` | with `input: file` | the argument the program reads its prompt file from; refused without it, unused otherwise |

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
argos rex agents add claude --argv '["node","/Users/me/bin/claude-step.mjs","--prompt-file"]' \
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
  programs that take a prompt file (`--prompt-file`). The file is removed when the step settles.

Neither mode puts the prompt in a log, the database, or the run record. Offline, `argos rex agents`
only records the choice; delivery is the adapter's (Phase 5).

The verified wire contract, the measured Rex behaviours (`shell`, `idempotency_key`), the security
posture, and the limitations are recorded in Phase 6 of the Rex executor plan.
