# @thaodangspace/argos-core

Runtime core of [Argos v2](https://github.com/thaodangspace/argos): a durable TypeScript workflow
engine with isolated compilation/evaluation, replay from one authoritative durable history, the
auto-daemon owner, and the only shipped worker adapter — herdr-core (`hc`). Paseo and Rex are not
part of this package; the operator policy and runtime validation accept only `hc` roles and
canonical `hc/<template>` targets.

Most users want the CLI (`@thaodangspace/argos`, the `argos` command) and the author SDK
(`@thaodangspace/argos-sdk`).

## Subpaths

The package root exposes only the package identity. The public v2 subpaths are narrow, explicit
ESM entry points; internal implementation modules (the durable layer, platform confinement, hc
transport and helpers) are not exported.

| Import | Contains |
|---|---|
| `@thaodangspace/argos-core` | package identity (`PACKAGE_NAME`) |
| `@thaodangspace/argos-core/v2/contracts` | strict versioned v2 contracts, limits and schema descriptors |
| `@thaodangspace/argos-core/v2/errors` | `ArgosV2Error` and stable v2 error codes |
| `@thaodangspace/argos-core/v2/evaluator` | offline isolated validation entry (`validateWorkflowSource`, artifact summary) |
| `@thaodangspace/argos-core/v2/rpc` | v2 RPC protocol/client types and strict result helpers |
| `@thaodangspace/argos-core/v2/daemon` | v2 daemon owner lifecycle |

## Shipped assets

The package carries the pinned isolated-helper assets under `assets/v2/`: `helper.mjs`, `native.c`
(the runtime-built native monitor/lock addon), `argos-sdk.d.ts` and `argos-sdk-runtime.js`. The
compiler asset is the exact pinned `typescript` 7.0.2 dependency (with its platform package). The
SDK package is pinned to the same version. `hc` workers run through the existing herdr-core
transport; no Paseo or Rex runtime or dependency is included. macOS and Linux only; Node
`>=22.19.0`.

MIT licensed.
