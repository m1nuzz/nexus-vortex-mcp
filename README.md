# nexus-vortex-mcp

[![CI](https://github.com/m1nuzz/nexus-vortex-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/m1nuzz/nexus-vortex-mcp/actions/workflows/ci.yml)
[![Facade license: MIT](https://img.shields.io/badge/facade-MIT-blue)](LICENSE)
[![Extension license: GPL-3.0](https://img.shields.io/badge/extension-GPL--3.0-orange)](#license)
[![Node >=22](https://img.shields.io/badge/node-%3E%3D22-brightgreen)](https://nodejs.org)
[![MCP SDK v2](https://img.shields.io/badge/MCP-SDK%20v2-8A2BE2)](https://www.npmjs.com/package/@modelcontextprotocol/server)

**The unified MCP server for [Nexus Mods](https://www.nexusmods.com) and [Vortex](https://www.nexusmods.com/about/vortex), built for OpenCode, Claude Code, and Codex agents.**

One TypeScript facade gives an agent the full Nexus Mods catalogue (search, files, downloads, collections, OAuth — **all 140 tools working**) and full control of your local Vortex (list/enable/deploy mods, conflicts, load order, profiles), plus read-only offline access to Vortex state when Vortex is closed. No Python at runtime.

Merged from three upstream projects (see [License](#license) for the matrix):

- **Talya1412/nexus-mcp** (MIT) — 140 Nexus REST v1 + GraphQL v2 tools, ported to TypeScript.
- **iheanyi/nexusmods-mcp** + **bimoalfarrabi fork** (MIT) — Nexus API via Vortex session reuse, bridge protocol, offline `state.v2` reading.
- **alandtse/vortex-mcp** (GPL-3.0-only) — the deep Vortex extension (deploy, conflicts, diagnostics) vendored in `packages/vortex-extension/`.

> Verified live against Vortex 2.12.0 and Cyberpunk 2077 (2.51) on 2026-12-16: facade ↔ extension proxy, bridge `/rpc`, offline snapshot reads, and live Nexus API calls.

## Features

- **140 Nexus tools, zero stubs** — free-text search (GraphQL v2), mod/file metadata, download links, verified downloads (MD5+SHA-256), collections, endorsements, comments, tags, user/account tools. 43 hand-ported handlers + 97 data-driven generic dispatches.
- **17 Vortex tools in the facade** — 8 live proxy tools (`vortex_status`, list profiles/mods/load order/conflicts/rules, `vortex_set_enabled`, `vortex_deploy`) plus 9 local `vortex_offline_*` read tools backed by a snapshot of Vortex `state.v2`.
- **One merged Vortex extension** — deep API (38 tools), iheanyi-compatible `POST /rpc` bridge with async jobs, and offline snapshot tools, all on one loopback port (default `3701`) behind one bearer token. `classic-level` ships prebuilt inside the plugin, so offline reads work inside Vortex's Electron runtime.
- **Session reuse, no key handling spread around** — with the bridge, Nexus calls can ride your existing Vortex login; `NEXUS_API_KEY` remains supported for standalone use.
- **Agent-safe by design** — read/write tier annotations on every tool, clear errors when Vortex is offline, write tools fail closed without a token, snapshot copies never open the live database.

## Quickstart

### Recommended: one-command setup (Windows)

```powershell
git clone https://github.com/m1nuzz/nexus-vortex-mcp.git
cd nexus-vortex-mcp
.\setup.ps1
```

`setup.ps1` is idempotent: it checks Node ≥ 22, builds the facade and the extension, installs the extension into Vortex (`%APPDATA%\Vortex\plugins\vortex-mcp`), generates/persists a `VORTEX_MCP_TOKEN` (User env, never printed), and prints the client config + next steps. Restart Vortex afterwards so the extension loads.

### Installing via an AI agent

Hand your agent [`INSTALL_FOR_AGENTS.md`](INSTALL_FOR_AGENTS.md) — it contains the exact commands, verification calls (port check, descriptor read, MCP initialize + tool call), client wiring, and a troubleshooting table. It was written so an agent needs no GUI clicking for this repo.

### Manual install

Requirements: Node ≥ 22, npm, pnpm (via Corepack), Vortex 2.x.

```bash
git clone https://github.com/m1nuzz/nexus-vortex-mcp.git
cd nexus-vortex-mcp
npm install --ignore-scripts
npm run build                 # facade -> packages/facade/dist/cli.js

cd packages/vortex-extension
pnpm install --frozen-lockfile
pnpm run build                # also packages classic-level into dist/node_modules
node scripts/install-local.mjs
```

Then generate a token, set it in the environment Vortex will inherit, and restart Vortex:

```powershell
$token = -join ((1..64) | ForEach-Object { '{0:x}' -f (Get-Random -Max 16) })
[Environment]::SetEnvironmentVariable("VORTEX_MCP_TOKEN", $token, "User")
# restart Vortex fully (all processes) so the extension picks the token up
```

The extension writes `%APPDATA%\Vortex\nexus-vortex-mcp\nexus-vortex-mcp.json` (port/url) and, with a 64-hex token, the iheanyi-compatible `%APPDATA%\Vortex\nexusmods-mcp\bridge.json`.

## Client configuration

### OpenCode

`~/.config/opencode/opencode.json` (or project `opencode.json`); see also [`opencode.example.json`](opencode.example.json):

```jsonc
{
  "mcp": {
    "nexus-vortex": {
      "type": "local",
      "command": ["node", "C:\\path\\to\\nexus-vortex-mcp\\packages\\facade\\dist\\cli.js"],
      "environment": {
        "NEXUS_API_KEY": "{env:NEXUS_API_KEY}",
        "VORTEX_MCP_PORT": "3701",
        "VORTEX_MCP_TOKEN": "{env:VORTEX_MCP_TOKEN}"
      },
      "enabled": true
    }
  }
}
```

### Claude Code

```bash
claude mcp add --transport stdio vortex-nexus -- node C:\path\to\nexus-vortex-mcp\packages\facade\dist\cli.js
```

### Codex

`~/.codex/config.toml`:

```toml
[mcp_servers.vortex-nexus]
command = "node"
args = ["C:\\path\\to\\nexus-vortex-mcp\\packages\\facade\\dist\\cli.js"]

[mcp_servers.vortex-nexus.env]
NEXUS_API_KEY = "paste-your-nexus-api-key"
VORTEX_MCP_TOKEN = "same-token-as-the-extension"
```

Environment variables:

| Variable | Purpose |
| --- | --- |
| `NEXUS_API_KEY` | Personal Nexus API key — free for any registered account (Settings → API Access). Used by standalone Nexus tools; bridge mode can reuse your Vortex session instead. |
| `VORTEX_MCP_TOKEN` | Extension bearer token (64 hex). Required on the extension for write tools and `/rpc`. Set **before** starting Vortex. |
| `VORTEX_MCP_URL` | Full extension endpoint override (default `http://127.0.0.1:{VORTEX_MCP_PORT}/mcp`) |
| `VORTEX_MCP_PORT` | Extension port (default `3701`) |
| `VORTEX_BRIDGE_FILE` | iheanyi bridge descriptor path override (facade discovery) |
| `VORTEX_STATE_DIR` | Offline snapshot source override (default: platform Vortex userData `state.v2`) |
| `NEXUS_OAUTH_CLIENT_ID` / `NEXUS_OAUTH_CLIENT_SECRET` / `NEXUS_OAUTH_REDIRECT_URI` | Optional OAuth2 PKCE; tokens persist to `~/.nexus-mcp/oauth-tokens.json`, Bearer takes precedence over API key |
| `MCP_HTTP_TOKEN`, `MCP_PORT` | Only for `node dist/cli.js --http` (loopback, token ≥ 32 chars) |

## Architecture

```mermaid
flowchart LR
    subgraph Clients["OpenCode / Claude Code / Codex"]
        A[AI agent]
    end
    subgraph Facade["packages/facade (MIT, TypeScript)"]
        F[MCP facade<br/>stdio + optional HTTP<br/>157 tools]
        N[Nexus client<br/>REST v1 + GraphQL v2, TTL cache]
    end
    subgraph VortexHost["Vortex 2.12 (Electron)"]
        E[Vortex extension GPL-3.0<br/>MCP /mcp + bridge /rpc<br/>127.0.0.1:3701]
        V[Vortex API]
        DB[(state.v2 LevelDB)]
    end
    A -->|stdio| F
    F -->|HTTPS apikey/Bearer| NX[(api.nexusmods.com)]
    F -->|HTTP MCP + token| E
    E --> V
    F -. snapshot copy, read-only .-> DB
    NX -. session reuse via bridge .-> E
```

License isolation is structural: the MIT facade **only talks HTTP** to the GPL extension; it never imports or links it. The extension is a separate package with its own toolchain. See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for request flows and failure modes.

## Tool catalog

Facade registers **157 tools**. Full list: [`docs/TOOLS.md`](docs/TOOLS.md) (generated from the dispatch registry).

| Group | Count | Notes |
| --- | --- | --- |
| Nexus hand-ported | 43 | validate, games, search, mod/files, download (MD5+SHA-256 verified), OAuth, collections mutations, scrapers, uploads |
| Nexus generic REST | 15 | single-call REST dispatch |
| Nexus generic GraphQL | 70 | single-query dispatch, upstream query texts verbatim |
| Nexus inline-args GraphQL | 9 | f-string mutation builders |
| Nexus game-id two-step | 3 | gameId lookup + main query |
| Vortex proxy (live) | 8 | status, profiles, mods, load order, conflicts, rules, set_enabled, deploy |
| Vortex offline (local) | 9 | snapshot reads: games, profiles, mods, load order, conflicts, duplicates, stale, history, info |

The extension itself exposes **47 MCP tools** (38 deep/diagnostic + 9 offline) and the iheanyi-compatible **`POST /rpc`** bridge surface (21 operations, async jobs) on the same port and token.

Offline honesty box: `vortex_offline_*` reads a **copied snapshot** of `state.v2`, never the live database. While Vortex is running its WAL/MANIFEST are locked on Windows — locked `.log` files are skipped (snapshot reflects last flushed SSTables, slightly stale), and if essential files stay locked the tools return a clear error pointing at the live `vortex_*` tools. With Vortex closed, offline reads are exact.

## Development

```bash
npm run typecheck   # facade
npm run build       # facade -> packages/facade/dist/
npm test            # facade: registry parity, schema contracts, unit, parity replay, stdio smoke
```

```bash
cd packages/vortex-extension
pnpm run ci         # typecheck + lint + format + tests + build (packaged classic-level included)
```

Test philosophy (see `docs/ARCHITECTURE.md`): every tool ships with handler + zod schema + unit test + contract test in the same commit. Registry parity and schema contracts are enforced against the extracted Talya golden registry; Nexus traffic in tests is mocked (MSW/fetch stubs) — no live calls, no secrets. CI (`.github/workflows/ci.yml`) runs typecheck + build + tests on Node 24 and fails on registry drift or coverage regressions.

Regenerating dispatch descriptors: `python scripts/generate_tools.py --manifest packages/facade/tests/fixtures/talya-manifest.json --sources-dir <nexus-mcp checkout>/nexus_mcp`.

## Repository layout

```
packages/facade/            MIT facade (npm workspace member)
  src/generated/tools.json    dispatch descriptors for all 140 Nexus tools
  src/hand.ts                 bespoke handlers (download, search, OAuth, scrapers, uploads...)
  src/executor.ts             generic REST/GraphQL descriptor execution
  src/nexus-client.ts         Nexus REST/GraphQL client, TTL cache, rate-limit snapshot
  src/oauth.ts                OAuth2 PKCE + token store
  src/schema.ts               JSON-schema -> zod conversion
  src/vortex-proxy.ts         live vortex_* HTTP proxy tools
  src/vortex-offline.ts       local vortex_offline_* snapshot tools
  src/server.ts, src/cli.ts   MCP server + stdio/HTTP entrypoint
  tests/                      parity + contract + unit + smoke tests
packages/vortex-extension/  GPL-3.0 extension (deep API + bridge /rpc + offline)
scripts/                    registry extraction + tool generation (dev-time)
docs/                       architecture + tool catalog
setup.ps1                   one-command Windows setup
INSTALL_FOR_AGENTS.md       agent-driven install guide
```

## Troubleshooting

Start with the table in [`INSTALL_FOR_AGENTS.md`](INSTALL_FOR_AGENTS.md#troubleshooting): port busy, 401/token mismatch, extension not loading, descriptor missing, write-tier fail-closed, offline snapshot errors while Vortex is running.

## License

MIT for the facade and repository scaffolding (root `LICENSE`); **GPL-3.0-only** for `packages/vortex-extension/` (`packages/vortex-extension/LICENSE.md`). The facade communicates with the extension exclusively over HTTP, so the MIT parts stay MIT.

Attribution: Nexus tools ported from **Talya1412/nexus-mcp** (MIT); bridge protocol and offline design from **iheanyi/nexusmods-mcp** and **bimoalfarrabi/vortex-nexus-mcp** (MIT); deep Vortex extension from **alandtse/vortex-mcp** (GPL-3.0). See [NOTICE.md](NOTICE.md) and each package's `UPSTREAM.md`.
