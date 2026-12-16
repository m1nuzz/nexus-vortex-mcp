# nexus-vortex-mcp

Unified TypeScript MCP server merging three existing projects into one
repository — with no Python at runtime:

- **Talya1412/nexus-mcp** (MIT, Python): all 140 Nexus Mods tools (REST v1 +
  GraphQL v2), ported to TypeScript in the facade.
- **iheanyi/nexusmods-mcp** (MIT, TypeScript): `bridge.json` discovery pattern
  and Vortex tool concepts, adopted by the facade proxy and the extension.
- **alandtse/vortex-mcp** (GPL-3.0-only, TypeScript): the Vortex extension
  vendored in `packages/vortex-extension/`, exposing Vortex control over a
  loopback MCP endpoint. Plus offline `state.v2` reading (after
  bimoalfarrabi's work) on the roadmap.

The MIT facade talks to the GPL extension **over HTTP only** — it never
imports or links it. See [NOTICE.md](NOTICE.md) for the full license matrix
and attributions.

## Architecture

```
MCP client (OpenCode / Claude / Codex / ...)
        │  stdio (default) or Streamable HTTP (--http, loopback + token)
        ▼
packages/facade  (MIT, TypeScript, @modelcontextprotocol/server v2)
  ├── 140 nexus_* tools
  │     ├── hand-ported handlers ............ src/hand.ts
  │     ├── generic REST dispatch ........... src/executor.ts (descriptors)
  │     ├── generic GraphQL dispatch ........ src/executor.ts
  │     ├── inline-args GraphQL mutations ... src/executor.ts
  │     ├── game-id two-step GraphQL ........ src/executor.ts
  │     └── pending (registered, clear error) src/server.ts
  ├── NexusClient: REST v1 + GraphQL v2, TTL cache, rate-limit snapshot,
  │   error hints, 429 retry  (src/nexus-client.ts)
  ├── OAuth2 PKCE store: token file, auto-refresh  (src/oauth.ts)
  └── 8 vortex_* proxy tools ──HTTP MCP──► Vortex extension
                                            http://127.0.0.1:3701/mcp
packages/vortex-extension  (GPL-3.0-only, separate package)
  └── alandtse/vortex-mcp v1.2.0 + bridge-file discovery (src/bridgeFile.ts)
        writes nexus-vortex-mcp.json (always) and the iheanyi-style
        nexusmods-mcp/bridge.json {version, port, token} when
        VORTEX_MCP_TOKEN is a 64-char hex string.
```

97 of the 140 Nexus tools are data-driven generic dispatches: `scripts/generate_tools.py`
classifies every registry entry from the upstream Python AST and emits
`packages/facade/src/generated/tools.json` (method/path/params for REST,
query text + variable specs for GraphQL). Input schemas are converted from
the extracted JSON schemas to zod at startup (`src/schema.ts`), so
`tools/list` annotations and argument names match the Python registry.

## Tool catalog and status

Total registered: **148** (140 `nexus_*` + 8 `vortex_*`).

| Kind | Count | Meaning |
| --- | --- | --- |
| Hand-ported | 19 | Bespoke TypeScript handlers with full upstream logic |
| Generic REST dispatch | 15 | Single `_call`/`_api` → method + path template + params/data |
| Generic GraphQL dispatch | 70 | Single `_gql_call` → literal/named query + variable specs |
| Inline-args GraphQL | 9 | f-string mutations with `_inline_args(...)` keywords |
| Game-id two-step GraphQL | 3 | `_GAME_ID_QUERY` lookup, then main query with `$gameId` |
| Pending | 24 | Registered for parity; return a clear "not yet ported" tool error |
| Vortex proxy | 8 | HTTP forward to the extension; clear error when unavailable |

Executable Nexus tools: **116 / 140**. Pending tools never silently succeed.

### Hand-ported (19)

`nexus_validate_key`, `nexus_get_games` (client-side filter),
`nexus_get_mod_files`, `nexus_get_download_link`, `nexus_download_mod_file`
(streaming download with MD5/SHA-256 verification, atomic rename),
`nexus_search_mods`, `nexus_get_mod_v2`, `nexus_get_user_v2`,
`nexus_search_collections`, `nexus_search_users`, `nexus_search_games`,
`nexus_resolve_domain`, `nexus_graphql_query`, `nexus_graphql_introspect`,
and the five OAuth tools (`nexus_oauth_login`, `nexus_oauth_exchange`,
`nexus_oauth_status`, `nexus_oauth_refresh`, `nexus_oauth_logout`).

### Generic dispatch (97)

- REST (15): `nexus_get_game`, `nexus_get_mod`, `nexus_get_mod_changelogs`,
  `nexus_get_latest_added`, `nexus_get_latest_updated`, `nexus_get_trending`,
  `nexus_get_updated_mods`, `nexus_get_file_info`, `nexus_search_by_md5`,
  `nexus_get_tracked_mods`, `nexus_track_mod`, `nexus_untrack_mod`,
  `nexus_get_endorsements`, `nexus_endorse_mod`, `nexus_abstain_endorsement`.
- GraphQL game-id two-step (3): `nexus_get_files_v2`, `nexus_get_news`,
  `nexus_get_tags`.
- Inline-args mutations (9) and the remaining 70 single-query GraphQL tools
  (account, admin, content, interactions, misc) run through the descriptor
  executor with the upstream query texts verbatim. Tools whose upstream body
  validates the game domain (`_check_domain`) keep that validation.

### Pending (24) — registered, honest errors

Variables built by custom Python logic (14): `nexus_get_file_hashes`,
`nexus_get_legacy_mods`, `nexus_search_media`, `nexus_create_message`,
`nexus_create_collection`, `nexus_create_or_update_revision`,
`nexus_reorder_pinned_comments`, `nexus_track_app_metric`,
`nexus_get_mods_batch`, `nexus_search_comments`, `nexus_create_comment`,
`nexus_get_files_by_uid`, `nexus_ignore_user`, `nexus_unignore_user`.

Inline-args mapping not plainly portable (2): `nexus_create_tag`,
`nexus_update_tag`.

Multi-step dispatch needing a bespoke handler (3):
`nexus_get_mod_endorsers`, `nexus_get_categories`,
`nexus_find_unreplied_comments`.

Custom (non-API) logic (5): `nexus_upload_attachment`, `nexus_scrape_page`,
`nexus_scrape_mod_page`, `nexus_scrape_mod_posts`, `nexus_get_mod_posts`.

### Vortex proxy tools (8)

`vortex_status`, `vortex_list_profiles`, `vortex_list_mods`,
`vortex_list_load_order`, `vortex_list_file_conflicts`,
`vortex_list_mod_rules`, `vortex_set_enabled`, `vortex_deploy`.
Reads forward to the corresponding extension tools; `vortex_set_enabled` /
`vortex_deploy` go through `vortex_dispatch` (`setModEnabled` /
`deploy-mods` with `__CALLBACK__`) and require the extension write tier
(`VORTEX_MCP_TOKEN` set on both sides). When Vortex or the extension is not
running, every `vortex_*` tool returns a clear "Vortex extension
unavailable" error — the facade never crashes.

## Setup

Requirements: Node >= 22 (developed on Node 24), npm.

```bash
git clone https://github.com/m1nuzz/nexus-vortex-mcp.git
cd nexus-vortex-mcp
npm install --ignore-scripts   # installs the facade workspace
npm run build                  # typecheck is separate: npm run typecheck
node packages/facade/dist/cli.js
```

Environment (see `packages/facade/.env.example`):

| Variable | Purpose |
| --- | --- |
| `NEXUS_API_KEY` | Nexus personal API key (v1 REST + v2 GraphQL auth fallback) |
| `NEXUS_OAUTH_CLIENT_ID` / `NEXUS_OAUTH_CLIENT_SECRET` / `NEXUS_OAUTH_REDIRECT_URI` | Optional OAuth2 (Bearer takes precedence; tokens persist to `~/.nexus-mcp/oauth-tokens.json`) |
| `VORTEX_MCP_URL` | Full extension endpoint (default `http://127.0.0.1:{VORTEX_MCP_PORT}/mcp`) |
| `VORTEX_MCP_PORT` | Extension port (default `3701`) |
| `VORTEX_MCP_TOKEN` | Extension bearer token (required on the extension for write tools) |
| `MCP_HTTP_TOKEN`, `MCP_PORT` | Only for `node dist/cli.js --http` (loopback, token >= 32 chars) |

### Client configuration

OpenCode (`opencode.example.json` at the repo root; adjust the path):

```json
{
  "mcp": {
    "nexus-vortex": {
      "type": "local",
      "command": ["node", "C:\\path\\to\\nexus-vortex-mcp\\packages\\facade\\dist\\cli.js"],
      "environment": {
        "NEXUS_API_KEY": "paste-your-nexus-api-key",
        "VORTEX_MCP_TOKEN": "same-token-as-the-extension"
      },
      "enabled": true
    }
  }
}
```

Claude Desktop (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "nexus-vortex": {
      "command": "node",
      "args": ["C:\\path\\to\\nexus-vortex-mcp\\packages\\facade\\dist\\cli.js"],
      "env": { "NEXUS_API_KEY": "paste-your-nexus-api-key" }
    }
  }
}
```

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.nexus-vortex]
command = "node"
args = ["C:\\path\\to\\nexus-vortex-mcp\\packages\\facade\\dist\\cli.js"]

[mcp_servers.nexus-vortex.env]
NEXUS_API_KEY = "paste-your-nexus-api-key"
```

### Vortex extension

The extension is a standalone GPL package with its own toolchain
(pnpm + tsup; see `packages/vortex-extension/package.json` and its upstream
README for install instructions, including `scripts/install-local.mjs`).
Set `VORTEX_MCP_TOKEN` in Vortex's environment before starting Vortex to
enable write tools; the facade's `vortex_*` read tools work without it.

## Development

```bash
npm run typecheck   # facade only (extension is excluded from the workspace)
npm run build       # tsc -> packages/facade/dist/
npm test            # Vitest: parity, schema contracts, mocked core tools,
                    # vortex proxy, stdio smoke (needs dist built first)
```

Tests make **no live Nexus calls** and need no secrets: fetch is mocked.
CI (`.github/workflows/ci.yml`) runs typecheck + build + test on Node 24.

Regenerating the dispatch descriptors (needs a `Talya1412/nexus-mcp`
checkout for full AST fidelity; the manifest snippets alone are truncated):

```bash
python scripts/generate_tools.py \
  --manifest packages/facade/tests/fixtures/talya-manifest.json \
  --sources-dir <nexus-mcp checkout>/nexus_mcp
```

## Repository layout

```
packages/facade/           MIT facade (npm workspace member)
  src/generated/tools.json   generated dispatch descriptors (140 tools)
  src/hand.ts                bespoke handlers (download, search, OAuth, ...)
  src/executor.ts            generic REST/GraphQL descriptor execution
  src/nexus-client.ts        Nexus REST/GraphQL client, cache, error hints
  src/oauth.ts               OAuth2 PKCE + token store
  src/schema.ts              JSON-schema -> zod conversion
  src/vortex-proxy.ts        vortex_* HTTP proxy to the extension
  src/server.ts, src/cli.ts MCP server + stdio/HTTP entrypoint
  tests/                     parity + contract + mocked unit + smoke tests
  UPSTREAM.md                per-component provenance
packages/vortex-extension/ GPL-3.0-only Vortex extension (alandtse v1.2.0)
scripts/generate_tools.py  registry -> dispatch descriptor generator
```

## Extension merge roadmap

The extension ships as upstream alandtse/vortex-mcp v1.2.0 plus bridge-file
discovery (above). Remaining integration steps, in order:

1. **iheanyi RPC bridge surface.** Expose iheanyi's `POST /rpc`
   `{operation, input}` contract (operations from
   `iheanyi/nexusmods-mcp` `src/operations.ts`: `vortex_status`,
   `vortex_games`, `vortex_mods`, `vortex_download_mod`, `vortex_job`, …)
   inside the extension next to MCP `/mcp`, sharing the same bearer token,
   so iheanyi-style clients work unchanged. The async job model
   (`vortex_job` polling) needs mapping onto alandtse's synchronous
   `vortex_dispatch` + `__CALLBACK__` semantics.
2. **Facade bridge-file discovery.** Resolve the extension endpoint from
   `bridge.json` / `nexus-vortex-mcp.json` (`VORTEX_BRIDGE_FILE`,
   `%APPDATA%/Vortex/nexus-vortex-mcp/…`) instead of env-only config, with
   env still winning when set.
3. **Offline `state.v2` reading (bimoalfarrabi).** Read Vortex's persisted
   state (`state.v2`) directly so read tools (profiles, mods, load order,
   downloads) work while Vortex is closed: map the state schema (profiles,
   persistent mods, downloads, load order) to the extension's read shapes,
   with fixture-based tests. Writes stay extension-only.
4. **Pending Nexus tools.** Port the 24 pending tools category by category
   (see the pending list above): first the custom-variable GraphQL tools
   (bespoke variable builders), then tag create/update inline mappings,
   then the multi-step tools, then web scraping and attachment upload.
   Each promotion moves a tool from `pending` to a descriptor kind or a
   hand handler and updates the status matrix + parity tests.
5. **Extension release packaging.** Add a maintained zip build
   (`pnpm build` + `scripts/install-local.mjs` flow) and version the merged
   extension independently of upstream tags.

## License

MIT for the facade and repository scaffolding (root `LICENSE`); GPL-3.0-only
for `packages/vortex-extension/` (`packages/vortex-extension/LICENSE.md`).
Attribution and per-component provenance: [NOTICE.md](NOTICE.md),
`packages/facade/UPSTREAM.md`, `packages/vortex-extension/UPSTREAM.md`.
