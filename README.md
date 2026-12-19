<div align="center">
  <h1>nexus-vortex-mcp</h1>
  <p><b>Search Nexus Mods, let your AI agent install your mods, manage Vortex profiles and deploy — all in natural language. STDIO or Streamable HTTP.</b>
  <div>140 Nexus tools • 17 Vortex tools • 47 extension tools</div>
  </p>
</div>

<div align="center">

[![CI](https://github.com/m1nuzz/nexus-vortex-mcp/actions/workflows/ci.yml/badge.svg?style=flat-square)](https://github.com/m1nuzz/nexus-vortex-mcp/actions/workflows/ci.yml) [![License: MIT facade](https://img.shields.io/badge/License-MIT%20facade-blue.svg?style=flat-square)](LICENSE) [![License: GPL-3.0 extension](https://img.shields.io/badge/License-GPL--3.0%20extension-orange.svg?style=flat-square)](#license) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-v2-8A2BE2?style=flat-square&logo=modelcontextprotocol&logoColor=white)](https://modelcontextprotocol.io/) [![TypeScript](https://img.shields.io/badge/TypeScript-%5E5.7-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/) [![Node](https://img.shields.io/badge/Node-%3E%3D22-brightgreen?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/) [![Tools](https://img.shields.io/badge/Tools-157-blue?style=flat-square)](#tool-catalog-and-status)

</div>

---

Nexus Mods catalogue and your local Vortex installation, unified behind one MCP server for OpenCode, Claude Code, and Codex. Search 140 Nexus tools (REST v1 + GraphQL v2), install and deploy mods through Vortex, inspect conflicts and load order, and read Vortex state offline — while your AI agent does the clicking. Zero Python at runtime.

Merged from three upstream projects (see [License](#license) for the matrix):

- **Talya1412/nexus-mcp** (MIT) — 140 Nexus REST v1 + GraphQL v2 tools, ported to TypeScript.
- **iheanyi/nexusmods-mcp** + **bimoalfarrabi fork** (MIT) — Nexus API via Vortex session reuse, bridge protocol, offline `state.v2` reading.
- **alandtse/vortex-mcp** (GPL-3.0-only) — the deep Vortex extension (deploy, conflicts, diagnostics) vendored in `packages/vortex-extension/`.

## Let your AI agent install your mods

Stop downloading archives by hand and clicking through Vortex. Connect this server to your coding agent and describe what you want in plain language:

```text
Install the latest Equipment-EX and Input Loader for Cyberpunk 2077, then deploy.
Update all my Cyberpunk mods that have a newer version on Nexus, and list what changed.
Which of my Vortex mods are outdated or conflicting? Disable the broken ones and redeploy.
Find the best-rated Cyberpunk 2077 visual mods updated for patch 2.51 and install the top three.
```

The agent searches Nexus, downloads through Vortex, enables, resolves conflicts, and deploys — you just confirm the plan. Read-only inspection works even with Vortex closed; live management asks you to launch Vortex first (see [FAQ](#faq)).

### Manual Vortex vs. nexus-vortex-mcp

| Task | Clicking through Vortex GUI | With nexus-vortex-mcp |
| :--- | :--- | :--- |
| Find a mod on Nexus | Browser tabs, manual download | `nexus_search_mods` in chat |
| Install + enable + deploy | Download → Install → Enable → Deploy clicks | One agent request, typed tool calls |
| Check what is outdated | Open every mod page | Batch version compare vs Nexus |
| Inspect conflicts / load order | Several panels | Single tool calls with structured output |
| Read state without Vortex | Impossible | `vortex_offline_*` snapshot reads |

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

Offline honesty box: `vortex_offline_*` reads a **copied snapshot** of `state.v2`, never the live database. While Vortex is running its WAL/MANIFEST are locked on Windows — locked `.log` files are skipped (snapshot reflects last flushed SSTables, slightly stale), and if essential files stay locked the facade tools return a clear error pointing at the live `vortex_*` tools. The extension-side offline tools additionally fall back to live Vortex API state in that case (labelled `state.v2 snapshot (locked) via live Vortex API`). With Vortex closed, offline reads are exact.

## Downloading on a free Nexus account

Vortex's extension API `nexusDownload` (used by `vortex_download_mod` and the bridge) is
premium-gated per account: on a free account Vortex 2.12 answers every call with the
toast "Only available to premium users" and starts nothing, even for free files.
Premium accounts can download straight through the MCP.

When no `key`/`expires` is given, `nexus_download_mod_file` asks Vortex to handle a
keyless `nxm://` link instead (`vortex_download_nxm`), then waits for the finished
download and copies it to the destination with MD5 verification:

- **Premium or direct-download-enabled files**: Vortex downloads natively through its own
  API (`mode: "native"`). No browser is opened.
- **Ordinary free-account files**: Nexus only issues the keyed `nxm://...?key=&expires=`
  link from a logged-in website session, so Vortex's free-user dialog has a **Download
  manually** button that opens the Nexus file page (`?tab=files&file_id=...&nmm=1`) in the
  default browser. The bridge clicks that button from the renderer DOM (`vortex_dom_click`)
  and keeps Vortex from raising itself. When that browser already has a logged-in Nexus
  session, the page sends the keyed `nxm://` link back to Vortex automatically (observed
  2-3 s after the click); otherwise sign in or start the download on that page. This cannot
  be made browserless through documented Nexus APIs: website `GenerateDownloadUrl` without
  a website login session returns an empty result or a Cloudflare challenge, and Vortex's
  OAuth token does not authenticate the website. The MCP automates Vortex's own dialog
  and key exchange instead of pretending that browser session step does not exist.

Trigger deduplication counts Vortex download states `init`, `started`, `finalizing`,
`redirect`, and `finished`; failed or paused records do not block a retry.

`vortex_window_quiet` suppresses Vortex raising itself while a dialog is being handled.
It patches `window.api.window` methods (`show`, `focus`, `restore`, `moveTop`,
`setAlwaysOnTop(id, true)`) to resolved promises for a bounded `holdMs` window
(default 15 s, max 120 s), then restores the originals; `{ "release": true }` restores
immediately. Manual taskbar activation still works. `vortex_install_download` also uses
this and auto-clicks the install dialog's **Continue** button.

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

## FAQ

**Can my AI agent install mods for me automatically?**
Yes — that is the point. The agent searches Nexus (`nexus_search_mods`), downloads files (`nexus_download_mod_file`), installs and enables them in your Vortex profile, and deploys, all through typed tool calls. Destructive operations are annotated as such, and write tools fail closed unless the extension token is configured on both sides.

**Is the Nexus API key free?**
Yes. Any registered Nexus Mods account can create a personal API key (Settings → API Access) at no cost; Premium is not required. There are hourly/daily request limits, and the facade caches reads and surfaces rate-limit headers. The bridge path can also reuse your existing Vortex Nexus session instead of a key.

**Do I need Vortex running?**
Only for live management. Nexus search/downloads and the `vortex_offline_*` snapshot reads work with Vortex closed (offline reads are exact then; while Vortex holds its database lock, offline tools explain the situation and the live `vortex_*` tools cover the same data). Enable/deploy operations need Vortex running with the extension loaded.

**Which AI clients work with this MCP server?**
OpenCode, Claude Code, and Codex are covered with ready-made configs above; any MCP client that can launch a local stdio process (or reach the optional Streamable HTTP mode) works too.

**Is Python required?**
No. The runtime is pure TypeScript on Node ≥ 22. The original Python implementation (Talya1412/nexus-mcp) was ported tool-for-tool; Python only remains in the repository as a development fixture recorder, never in the shipped runtime.

**Which games are supported?**
Any Vortex-managed game for live/offline reads, and any Nexus game domain for catalogue tools (search, files, downloads). Verified end-to-end on Cyberpunk 2077 (2.51) with Vortex 2.12.0.

## License

MIT for the facade and repository scaffolding (root `LICENSE`); **GPL-3.0-only** for `packages/vortex-extension/` (`packages/vortex-extension/LICENSE.md`). The facade communicates with the extension exclusively over HTTP, so the MIT parts stay MIT.

Attribution: Nexus tools ported from **Talya1412/nexus-mcp** (MIT); bridge protocol and offline design from **iheanyi/nexusmods-mcp** and **bimoalfarrabi/vortex-nexus-mcp** (MIT); deep Vortex extension from **alandtse/vortex-mcp** (GPL-3.0). See [NOTICE.md](NOTICE.md) and each package's `UPSTREAM.md`.
