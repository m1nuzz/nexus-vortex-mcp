# Architecture — nexus-vortex-mcp

One repository, two independently licensed packages, one HTTP boundary between
them. The MIT facade is the only thing an MCP client talks to; the GPL Vortex
extension is a separate program the facade reaches over loopback HTTP.

## Diagram

```mermaid
flowchart LR
    subgraph clients["MCP clients"]
        OC["OpenCode"]
        CL["Claude"]
        CX["Codex"]
    end

    subgraph facade["packages/facade — MIT, TypeScript"]
        CLI["dist/cli.js<br/>stdio (default) or Streamable HTTP (--http)"]
        SRV["MCP server<br/>148 tools: 140 nexus_* + 8 vortex_*"]
        NXC["NexusClient<br/>REST v1 + GraphQL v2, TTL cache,<br/>429 retry, error hints"]
        OA["OAuth2 PKCE store<br/>token file, auto-refresh"]
        VPX["VortexProxy<br/>JSON-RPC over HTTP, JSON + SSE parsing"]
        CLI --> SRV
        SRV --> NXC
        SRV --> OA
        SRV --> VPX
    end

    subgraph extension["packages/vortex-extension — GPL-3.0-only"]
        MCP["HTTP MCP endpoint<br/>http://127.0.0.1:3701/mcp<br/>Bearer token (VORTEX_MCP_TOKEN)"]
        BF["Bridge files<br/>nexus-vortex-mcp.json (always)<br/>nexusmods-mcp/bridge.json (64-hex token only)"]
        MCP --> BF
    end

    NEXUS["api.nexusmods.com<br/>REST v1 + GraphQL v2"]
    VORTEX["Vortex application<br/>extension host + Vortex API"]
    STATE[("state.v2<br/>Vortex persisted state<br/>(planned, offline reads)")]

    OC -->|stdio| CLI
    CL -->|stdio| CLI
    CX -->|stdio| CLI

    NXC -->|HTTPS| NEXUS
    OA -->|HTTPS| NEXUS

    VPX -->|"HTTP POST /mcp<br/>initialize + tools/call"| MCP
    MCP -->|"Vortex API calls<br/>(in-process extension)"| VORTEX
    STATE -.->|"roadmap: direct file read;<br/>writes stay extension-only"| SRV
```

## Components

### Facade — `packages/facade/` (MIT)

The MCP server clients connect to. Entry point `dist/cli.js`
(package `bin`, built by `tsc -p tsconfig.build.json` from the root workspace
via `npm run build`). Transport is stdio by default; `--http` serves
Streamable HTTP on loopback behind `MCP_HTTP_TOKEN` (see root `README.md`).

| Source | Role |
| --- | --- |
| `src/server.ts`, `src/cli.ts` | MCP server assembly, tool registration (incl. the 24 pending Nexus tools), stdio/HTTP entrypoint |
| `src/hand.ts` | 19 hand-ported Nexus handlers (key validation, downloads with hash verification, search, OAuth tools, …) |
| `src/executor.ts` | Generic descriptor dispatch for 97 Nexus tools (REST, GraphQL, inline-args mutations, game-id two-step) |
| `src/generated/tools.json` | Generated dispatch descriptors for all 140 Nexus tools (name, description, annotations, input schema, kind) |
| `src/schema.ts` | JSON-schema → zod conversion at startup, so `tools/list` matches the upstream registry |
| `src/nexus-client.ts` | Nexus REST v1 + GraphQL v2 client: TTL cache, rate-limit snapshot, error hints, 429 retry |
| `src/oauth.ts` | OAuth2 PKCE flow + persisted token store (Bearer takes precedence over `NEXUS_API_KEY`) |
| `src/vortex-proxy.ts` | The 8 `vortex_*` tools: forwards each call to the extension over HTTP (see below) |

### Extension — `packages/vortex-extension/` (GPL-3.0-only)

A Vortex extension (vendored `alandtse/vortex-mcp` v1.2.0 plus bridge-file
discovery) that runs **inside** Vortex and serves a stateless Streamable HTTP
MCP endpoint at `http://127.0.0.1:3701/mcp` (port overridable with
`VORTEX_MCP_PORT`). It registers read tools always; write tools only when
`VORTEX_MCP_TOKEN` is set in Vortex's environment (fail closed). With a token
configured, every request must carry `Authorization: Bearer <token>`.

On startup it writes discovery descriptors under Vortex's user-data directory
(`%APPDATA%\Vortex` on Windows):

| File | Contents | When |
| --- | --- | --- |
| `nexus-vortex-mcp\nexus-vortex-mcp.json` | `{version: 1, port, url, tokenConfigured}` | always |
| `nexusmods-mcp\bridge.json` | `{version: 1, port, token}` (iheanyi-style) | only when the configured token is a 64-char hex string |

The token is never invented by the extension — it only advertises what was
configured. `VORTEX_BRIDGE_FILE` can override the `bridge.json` path for
portable/sandboxed installs.

## Request flows

**Nexus tool call** — client → facade (stdio) → handler/descriptor executor →
`NexusClient` → Nexus REST v1 or GraphQL v2 over HTTPS. Auth: OAuth Bearer if a
stored token exists, else `NEXUS_API_KEY`. Responses pass through a TTL cache;
429s are retried with the rate-limit snapshot attached to error hints.

**Vortex read** — client → facade `vortex_*` tool → `VortexProxy` sends
JSON-RPC `initialize` (best-effort on the stateless transport, 30s timeout),
then `tools/call` for the mapped extension tool (`list_profiles`, `list_mods`,
`vortex_describe`, …) to `http://127.0.0.1:3701/mcp`, parsing either JSON or SSE
`data:` frames. The extension executes the corresponding Vortex API call in
Vortex and returns the result, which the facade parses (JSON when possible)
and returns to the client. If Vortex or the extension is unreachable, every
`vortex_*` tool returns a clear "Vortex extension unavailable" error — the
facade never crashes.

**Vortex write** — `vortex_set_enabled` and `vortex_deploy` go through the
extension's `vortex_dispatch` (`setModEnabled`, and `deploy-mods` awaited via
its `__CALLBACK__` convention). These require the write tier: the same
`VORTEX_MCP_TOKEN` set on the extension (Vortex's environment, read at startup)
and presented by the facade (`VORTEX_MCP_TOKEN` in the facade's environment,
sent as the Bearer header). See [TOOLS.md](TOOLS.md) for the exact mapping.

## Configuration precedence (facade → extension)

1. `VORTEX_MCP_URL` — full endpoint URL, wins when set.
2. `VORTEX_MCP_PORT` — port only; endpoint becomes `http://127.0.0.1:<port>/mcp`.
3. Default port `3701`.

Bridge-file discovery inside the facade (resolving the endpoint from
`nexus-vortex-mcp.json` / `bridge.json` instead of env-only config) is a
roadmap item in the root `README.md`; today the facade is env-driven, and the
descriptor files are for users/tools to inspect and verify.

## License isolation

The repository deliberately keeps two license domains apart:

- **Facade + repo scaffolding: MIT** (`LICENSE` at the root; facade
  `package.json` `"license": "MIT"`).
- **`packages/vortex-extension/`: GPL-3.0-only** (its own `LICENSE.md` and
  `package.json` `"license": "GPL-3.0-only"`; vendored from
  `alandtse/vortex-mcp`, see its `UPSTREAM.md`).

The isolation mechanism is architectural, not just organizational:

- The facade **never imports, links, or copies** extension code. Its only
  coupling is the public wire contract: JSON-RPC 2.0 `initialize`/`tools/call`
  over HTTP to a loopback endpoint, plus plain-text descriptor files.
- The extension is a **separate package with its own toolchain** (pnpm + tsup,
  excluded from the npm workspace) and runs in a separate process
  (inside Vortex, not inside the facade).
- Building both from one clone therefore does not merge the codebases:
  each side can be built, tested, and redistributed under its own license
  terms. The full provenance/license matrix is in `NOTICE.md` at the repo
  root and `packages/facade/UPSTREAM.md` / `packages/vortex-extension/UPSTREAM.md`.

Practical consequence: changes to the facade must treat the extension as a
black-box HTTP peer (timeout, unavailable-error, SSE/JSON tolerance), and
changes to the extension must keep the endpoint contract the proxy expects.

## Offline `state.v2` path (planned)

Read tools currently require a running Vortex: they are served by the
extension in-process, via the Vortex API. The roadmap (root `README.md`,
"Extension merge roadmap" item 3) adds an **offline path**: reading Vortex's
persisted `state.v2` directly (profiles, persistent mods, downloads, load
order) so read tools keep working while Vortex is closed, mapped to the same
read shapes the extension returns, with fixture-based tests. Two properties
are fixed by design regardless of implementation details:

- **Writes stay online.** Anything mutating (enable/disable, deploy, rules)
  remains extension-only through the authenticated HTTP endpoint — never
  through direct state writes.
- **Same tool surface.** Offline reads should be indistinguishable from
  extension reads to the MCP client, so the facade can fall back to `state.v2`
  when the endpoint is unavailable rather than erroring.

Until that lands, the dotted arrow in the diagram is the whole truth: no
offline reads exist yet, and a stopped Vortex means `vortex_*` tools report
unavailable.

## See also

- [TOOLS.md](TOOLS.md) — tool catalog (148 tools) and status matrix.
- [../INSTALL_FOR_AGENTS.md](../INSTALL_FOR_AGENTS.md) — setup + verification for agents.
- Root `README.md` — upstream provenance, per-tool status lists, roadmap.
- `NOTICE.md` — license matrix and attributions.
