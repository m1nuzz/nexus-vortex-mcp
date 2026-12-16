# Tool catalog — nexus-vortex-mcp

Total registered tools: **157** = **140 `nexus_*`** (Nexus Mods API) +
**8 `vortex_*`** (proxied to the Vortex extension over HTTP) +
**9 `vortex_offline_*`** (offline `state.v2` reads; see below).

This page is a map, not the source of truth. The authoritative, complete list
is generated at runtime and available two ways:

- **Live:** MCP `tools/list` on the facade (the smoke test in
  [../INSTALL_FOR_AGENTS.md](../INSTALL_FOR_AGENTS.md) §5d does exactly this and
  asserts the 157 / 140 / 17 counts — 17 `vortex_*`-prefixed because the
  9 `vortex_offline_*` names also start with `vortex_`).
- **On disk:** `packages/facade/src/generated/tools.json` — one descriptor per
  Nexus tool with `name`, `description`, `annotations`, `inputSchema`, and
  `kind`. The 8 `vortex_*` definitions live in `packages/facade/src/vortex-proxy.ts`
  (`VORTEX_TOOLS`) and are reproduced in full below; the 9 `vortex_offline_*`
  definitions live in `packages/facade/src/vortex-offline.ts` (`OFFLINE_TOOLS`).

To dump every Nexus tool name (and its dispatch kind) from a checkout:

```powershell
$tools = Get-Content .\packages\facade\src\generated\tools.json -Raw | ConvertFrom-Json
$tools | Group-Object kind | Select-Object Name, Count
$tools.name
```

## Nexus tools (140 `nexus_*`)

### Status matrix

Executable Nexus tools: **116 / 140**. The remaining 24 are registered for
upstream parity but return a clear "not yet ported" tool error — pending tools
never silently succeed.

| Kind (in `tools.json`) | Count | Meaning |
| --- | ---: | --- |
| `hand` | 19 | Bespoke TypeScript handlers with full upstream logic (`src/hand.ts`, OAuth in `src/oauth.ts`) |
| `rest` | 15 | Generic REST dispatch: method + path template + params (`src/executor.ts`) |
| `graphql` | 70 | Generic GraphQL dispatch: single query + variable specs (`src/executor.ts`) |
| `graphqlInline` | 9 | Inline-args GraphQL mutations (upstream `_inline_args(...)` keywords) |
| `graphqlGameId` | 3 | Two-step GraphQL: `_GAME_ID_QUERY` domain→id lookup, then main query with `$gameId` |
| `pending` | 24 | Registered, honest "not yet ported" errors (`src/server.ts`) |

### Largest verb groups

Counts taken from the generated descriptors; `nexus_get_*` alone is 58 tools.
Next largest groups: `nexus_update_*` (8), `nexus_search_*` (7),
`nexus_create_*` (6), `nexus_oauth_*` (5). The full name-by-name list is in
`tools.json` (command above) — this page deliberately does not re-list all 140
names, because a copied list would silently drift from the descriptors.

### Hand-ported (19)

`nexus_validate_key`, `nexus_get_games` (client-side filter),
`nexus_get_mod_files`, `nexus_get_download_link`, `nexus_download_mod_file`
(streaming download with MD5/SHA-256 verification and atomic rename),
`nexus_search_mods`, `nexus_get_mod_v2`, `nexus_get_user_v2`,
`nexus_search_collections`, `nexus_search_users`, `nexus_search_games`,
`nexus_resolve_domain`, `nexus_graphql_query`, `nexus_graphql_introspect`,
and the five OAuth tools: `nexus_oauth_login`, `nexus_oauth_exchange`,
`nexus_oauth_status`, `nexus_oauth_refresh`, `nexus_oauth_logout`.

### Generic REST dispatch (15)

`nexus_get_game`, `nexus_get_mod`, `nexus_get_mod_changelogs`,
`nexus_get_latest_added`, `nexus_get_latest_updated`, `nexus_get_trending`,
`nexus_get_updated_mods`, `nexus_get_file_info`, `nexus_search_by_md5`,
`nexus_get_tracked_mods`, `nexus_track_mod`, `nexus_untrack_mod`,
`nexus_get_endorsements`, `nexus_endorse_mod`, `nexus_abstain_endorsement`.

### Generic GraphQL dispatch (82 = 70 + 9 + 3)

- Game-id two-step (3): `nexus_get_files_v2`, `nexus_get_news`, `nexus_get_tags`.
- Inline-args mutations (9) and the remaining 70 single-query GraphQL tools
  (account, admin, content, interactions, misc) run through the descriptor
  executor with the upstream query texts verbatim. Tools whose upstream body
  validates the game domain keep that validation. Their individual names are
  the `graphql` and `graphqlInline` entries in `tools.json` — use the dump
  command above rather than trusting any secondary list.

### Pending (24) — registered, honest errors

- Custom Python variable builders (14): `nexus_get_file_hashes`,
  `nexus_get_legacy_mods`, `nexus_search_media`, `nexus_create_message`,
  `nexus_create_collection`, `nexus_create_or_update_revision`,
  `nexus_reorder_pinned_comments`, `nexus_track_app_metric`,
  `nexus_get_mods_batch`, `nexus_search_comments`, `nexus_create_comment`,
  `nexus_get_files_by_uid`, `nexus_ignore_user`, `nexus_unignore_user`.
- Inline-args mapping not plainly portable (2): `nexus_create_tag`,
  `nexus_update_tag`.
- Multi-step dispatch needing a bespoke handler (3): `nexus_get_mod_endorsers`,
  `nexus_get_categories`, `nexus_find_unreplied_comments`.
- Custom (non-API) logic (5): `nexus_upload_attachment`, `nexus_scrape_page`,
  `nexus_scrape_mod_page`, `nexus_scrape_mod_posts`, `nexus_get_mod_posts`.

## Vortex tools (8 `vortex_*`)

Defined in `packages/facade/src/vortex-proxy.ts` (`VORTEX_TOOLS`). The facade
forwards each call over HTTP to the extension at
`http://127.0.0.1:3701/mcp` (overridable via `VORTEX_MCP_URL`/`VORTEX_MCP_PORT`),
sending `Authorization: Bearer <VORTEX_MCP_TOKEN>` when a token is configured.
When Vortex or the extension is not running, every `vortex_*` tool returns a
clear "Vortex extension unavailable" error — the facade never crashes.

| Facade tool | Extension target | Arguments | Access |
| --- | --- | --- | --- |
| `vortex_status` | `vortex_describe` | — | read-only; returns `{reachable, endpoint, keys, …Counts}` summary of the extension's API surface |
| `vortex_list_profiles` | `list_profiles` | `gameId?` (Vortex game id; omit for all games) | read-only |
| `vortex_list_mods` | `list_mods` | `gameId?` (defaults to active game), `enabledOnly?`, `nameFilter?` (case-insensitive substring), `limit?` (max 500) | read-only; includes enabled state for the active profile |
| `vortex_list_load_order` | `list_load_order` | — | read-only; plugin load order (`.esp`/`.esm`/`.esl`) sorted by index |
| `vortex_list_file_conflicts` | `list_file_conflicts` | `gameId?`, `nameFilter?`, `limit?` (max 500) | read-only; files provided by more than one enabled mod |
| `vortex_list_mod_rules` | `list_mod_rules` | `modId` (required), `gameId?` | read-only; before/after/requires/conflicts rules with target mod names resolved |
| `vortex_set_enabled` | `vortex_dispatch` with `action=setModEnabled`, args `[profileId, modId, enabled]` | `profileId`, `modId`, `enabled` (all required) | **write tier required** (`VORTEX_MCP_TOKEN` on both sides); idempotent |
| `vortex_deploy` | `vortex_dispatch` with `action=deploy-mods`, args `["__CALLBACK__"]` | `expectedActiveProfileId?`, `expectedActiveGameId?` (fail-closed guards) | **write tier required; destructive** (writes mod files into the game through Vortex) |

Notes:

- Read tools work without a token; the extension only registers write tools
  when `VORTEX_MCP_TOKEN` is set in Vortex's environment (fail closed).
- `vortex_deploy` is annotated destructive and not idempotent; the optional
  `expectedActive*` guards make it fail unless the named profile/game is the
  active one at call time.
- Argument ids are Vortex-local ids (profile/mod/game), not Nexus ids —
  discover them with `vortex_list_profiles` / `vortex_list_mods` first.

## Offline tools (9 `vortex_offline_*`)

Read-only tools over Vortex's persisted `state.v2`. The **same 9 names and
result shapes** exist twice: facade-local in
`packages/facade/src/vortex-offline.ts` (`OFFLINE_TOOLS`, served in the facade
process — the ones an MCP client sees), and in the extension in
`packages/vortex-extension/src/offlineState.ts` (registered in
`packages/vortex-extension/src/mcpServer.ts`), reachable directly at
`http://127.0.0.1:3701/mcp`. Both snapshot-copy `state.v2` to a temp dir and
open the copy; neither ever opens or writes the live directory.

Availability differs by host:

- **Facade-local:** works with Vortex closed. While Vortex is running and
  holds the LevelDB lock, a locked essential snapshot file makes the tool
  return a clear `state_unavailable` error ("Could not snapshot Vortex state
  …") — close Vortex and retry, or use the live `vortex_*` tools. There is no
  live fallback on this path.
- **Extension:** tries the snapshot copy first; when the copy is locked by the
  running Vortex, it falls back to live Vortex API state instead of failing.
  Every result's `source` field says which path answered: `"state.v2 snapshot"`
  for the snapshot path, a live-API label for the fallback path.

Most tools require `gameId` (Vortex slug, e.g. `skyrimse`); omitting it returns
a `missing_game` error pointing at `vortex_offline_games`.

| Tool | Arguments | Result shape (key fields) |
| --- | --- | --- |
| `vortex_offline_games` | — | `source`, `games[]` (`gameId`, `modCount`, `activeProfileId`) |
| `vortex_offline_profiles` | `gameId?` | `source`, `profiles[]` (`profileId`, `gameId`, `name`, `lastActivated`, `active`) |
| `vortex_offline_mods` | `gameId`, `profileId?`, `offset?` (default 0), `limit?` (default 50, max 200) | `source`, `gameId`, `profileId`, `items[]`, `total`, `enabledCount`, `nextOffset` |
| `vortex_offline_load_order` | `gameId`, `profileId?` (defaults to active profile), `deployer?` | `source`, `gameId`, `profileId`, `kind` (`plugin`/`file-based`), `key`, `entries[]`, `total` |
| `vortex_offline_conflicts` | `gameId`, `profileId?` | `source`, `gameId`, `profileId`, `note`, `enabledDependencyOrVariantMods[]`, `loadOrderNames[]`, `loadOrderTotal` |
| `vortex_offline_duplicates` | `gameId` | `source`, `gameId`, `duplicateNexusMods[]`, `duplicateNames[]` |
| `vortex_offline_stale` | `gameId` | `source`, `gameId`, `candidates[]`, `totalCandidates` |
| `vortex_offline_history` | `limit?` (default 50, max 200) | `source`, `entries[]`, `total` |
| `vortex_offline_info` | `gameId` | `source`, `gameId`, `path`, `store`, `installPath`, `gameVersion`, `deployCounter`, `needToDeploy`, `account` (`name`, `userId`, `isPremium`, `isSupporter`) |

Snapshot results may lag live state (a locked active WAL is skipped, leaving
the last flushed SSTables); the extension's live-API fallback reads current
state. Writes stay on the live `vortex_*` path only — offline tools never
mutate.

## See also

- [ARCHITECTURE.md](ARCHITECTURE.md) — how calls flow client → facade → Nexus/extension.
- Root `README.md` — tool-status narrative, setup, and the extension merge roadmap
  (pending-tool promotion order lives there).
- `packages/facade/src/generated/tools.json` — generated descriptors (source of truth).
- `packages/facade/src/vortex-proxy.ts` — `VORTEX_TOOLS` definitions (source of truth above).
- `packages/facade/src/vortex-offline.ts` — `OFFLINE_TOOLS` definitions (offline section above).
