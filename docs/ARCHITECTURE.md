# Architecture

## Scope

This document records package ownership, dependency direction, core internal
layers, public entry points, runtime ownership, and excluded surfaces.

## Package graph

```text
packages/cli
  imports -> codepunk-core, codepunk-protocol

packages/core
  imports -> codepunk-protocol

packages/protocol
  imports -> no Codepunk package
```

The formal direction is `protocol <- core <- cli`. Relative paths that escape a
package root and unapproved subpath imports into another package are rejected.

## Core internal layers

`packages/core/src/` is physically organized into 7 layered top-level
directories enforced by `scripts/check-repo.mjs` (`core.layer` and `core.cycle`
Tarjan SCC checks):

```text
L0  platform/       OS/FS/path/hash/file-lock/shell primitives (fan-out 0)
L1  shared/         Pure domain helpers & audited npm wrappers (TOML, glob, SSRF, redact)
L2  foundation/     Core state & contracts (compat, config, trust, evidence, artifacts, network)
L3  security/       Policy, autonomy, sandbox, approval, permissions, verdict
    state/          Sessions, checkpoints, retention, model, context, memory
    capabilities/   Tools, search, webfetch, websearch, diagnostics, mcp, skills, agents, hooks, product, work
L4  runtime/        Engine orchestration, adapters, wrap, delivery, workers, background, daemon, ops, plugin, reviewer
```

Every internal import must satisfy `dstLayer <= srcLayer`, and zero circular
dependencies (Tarjan SCCs) are permitted across core submodules.

## CLI TUI internal layers

`packages/cli/src/tui/` is organized into 5 layered directories enforced by
`scripts/check-repo.mjs` (`cli.layer` and `cli.cycle` Tarjan SCC checks):

```text
T0  renderers/      Pure message/tool renderers (fan-out 0)
    components/     Pure TUI components, panels, and frame primitives
T1  approval/       Approval and question channels
T2  format/         Read-only view models, formatters, and panel builders
T3  chrome/         Header, footer, statusline, title, and widget chrome
T4  commands/       Interactive slash commands and actions
```

Root orchestration modules (`extension.ts`, `setup.ts`, `events.ts`,
`runtime.ts`, `state.ts`) wire the layers together; layer directories themselves
must satisfy `dstLayer <= srcLayer` with zero inter-layer cycles.

## Ownership

| Package             | Owns                                                                                                             | Must not own                                                     |
| ------------------- | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `codepunk-protocol` | Boundary schemas, shared enums, record shapes, daemon/ACP envelopes, version constants                           | Engine behavior, terminal behavior, host adapters                |
| `codepunk-core`     | Runtime, policy boundary, approvals, sandbox, tools, evidence, sessions, delivery, workers, daemon server/client | Terminal rendering, command-line parsing, product surface policy |
| `codepunk-cli`      | TUI, print/JSON output, daemon/view surfaces, approvals channel, arguments, exit codes                           | Policy decisions, direct tool execution, hidden business rules   |

## Public entry points

- `codepunk-protocol` and `codepunk-cli` declare a single `.` export with ESM
  and TypeScript declaration targets under `dist/`.
- `codepunk-core` (`private: true`) declares `.` (the CLI product facade) plus
  two gate-enforced internal subpaths: `./testing` (allowed only in `tests/` and
  `eval/`) and `./plugin-host` (allowed only for the isolated plugin child
  bundle in `packages/cli/build.mjs`). Wildcard and deep arbitrary subpaths
  remain rejected.

## Dependency policy

The reviewed runtime set is:

| Dependency                        | Exact version | Owner     | License      |
| --------------------------------- | ------------- | --------- | ------------ |
| `@earendil-works/pi-ai`           | `1.7.0`       | core      | MIT          |
| `@earendil-works/pi-coding-agent` | `1.7.0`       | core, cli | MIT          |
| `@earendil-works/pi-mcp`          | `1.7.0`       | core      | MIT          |
| `@earendil-works/pi-tui`          | `1.7.0`       | cli       | MIT          |
| `@anthropic-ai/sandbox-runtime`   | `0.0.83`      | core      | Apache-2.0   |
| `entities`                        | `9.0.0`       | core      | BSD-2-Clause |
| `ipaddr.js`                       | `2.5.0`       | core      | MIT          |
| `minimatch`                       | `11.0.3`      | core      | BlueOak-1.0  |
| `smol-toml`                       | `1.9.1`       | core      | BSD-3-Clause |
| `typebox`                         | `1.3.27`      | protocol  | MIT          |

Internal workspace dependencies use the exact version declared in the root
`package.json`, and all three packages carry that same version. Any external
runtime dependency outside this table requires explicit review and a matching
checker update.

## Runtime data boundary

The product repository contains source, tests, product documentation, and
build configuration. It does not contain research, spikes, probes, screenshots,
archives, runtime state, sessions, evidence, logs, caches, editor state, or
local environment files. Generated dependencies and build output are local,
ignored, and never committed.

## Platform boundary

macOS, Linux, Windows 10 22H2 (build 19045+), and Windows 11 are supported
development platforms on x64. Windows ARM64 is not supported. See
[`PLATFORMS.md`](PLATFORMS.md).

## Change control

Changing package ownership, the dependency direction, the public export shape,
the reviewed runtime dependency set, the supported platform claim, or the
commit policy requires explicit review before implementation.

## Daemon protocol

The in-process surface remains the primary execution path. A local daemon adds
observation, control, and ACP JSON-RPC surfaces over Unix domain sockets.
`packages/protocol` owns the envelopes, payload schemas, scopes, limits, and
version; `packages/core` owns the server, client, control stream, and ACP
bridge; `packages/cli` exposes the `daemon`, `view`, and `acp` surfaces. Details
are in [`PROTOCOL.md`](PROTOCOL.md).
