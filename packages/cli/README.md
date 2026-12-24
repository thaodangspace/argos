# @thaodangspace/argos

The `argos` command-line client for [Argos v2](https://github.com/thaodangspace/argos): submit a
durable TypeScript workflow, let Argos own the run, and inspect or decide it later from any client.
Argos is a breaking v2 release with `hc` (herdr-core) as the only backend; there is no web UI,
YAML playbook engine, schedule startup or Paseo/Rex support.

## Install

```sh
npm i -g @thaodangspace/argos     # provides `argos`
```

Requires Node `>=22.19.0`. On first use the CLI discovers or auto-starts one private v2 daemon per
home (`~/.argos/v2/`, overridable by `ARGOS_V2_HOME`). The CLI never opens SQLite itself; v1 state
is never read or changed.

## Commands

```sh
argos validate review.ts --json
argos run review.ts --input-json '{"goal":"Review the login flow"}' --request-id review-42 --json
argos wait <runId> --until gate-or-terminal --timeout 5m --json
argos status <runId> --json
argos watch <runId> --jsonl
argos gates --json
argos decide <runId> <gateId> accept --json
argos cancel <runId> --json
argos resume <runId> --json
argos ls --json
argos daemon start|status|stop [--json]
```

`validate` is offline and executes no workflow effects. Every other command talks to the local
authenticated auto-daemon over its private Unix socket. Exit codes are `0` success, `1`
runtime/terminal failure, `2` usage/validation, `3` daemon/authentication, and `4` wait timeout.
`run` returns after durable admission; use `wait` for the terminal result or `watch` for bounded
streaming progress. The daemon retains complete run data in its private v2 home for the run
lifetime; no automatic purge or public deletion API exists.

## Related packages

- `@thaodangspace/argos-sdk` — the author SDK imported by workflow source.
- `@thaodangspace/argos-core` — the runtime core pinned to this CLI's exact version.

MIT licensed.
