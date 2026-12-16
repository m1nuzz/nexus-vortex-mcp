# vortex-mcp

A [Vortex](https://www.nexusmods.com/about/vortex/) extension that runs an
MCP ([Model Context Protocol](https://modelcontextprotocol.io)) server inside
Vortex, so an AI agent (Claude, etc.) can list, install, enable/disable,
deploy, and purge mods, and switch profiles/games — all through one local
endpoint, no clicking through the UI.

Source: https://github.com/alandtse/vortex-mcp · License:
[GPL-3.0](LICENSE.md) · Nexus:
https://www.nexusmods.com/games/site/mods/2263

## Status

Unit- and integration-tested — see `pnpm run test`. Every read tool and
every `vortex_dispatch` fallback tier has been verified against a real
Vortex install on a disposable test profile, with a `backup_state` snapshot
taken first. `launch_game` was verified end to end (deploy, launch, real
game process came up) since unlike everything else here it has a visible
real-world side effect. The `start-download` event (installing a mod from a
URL) is never exercised outside unit tests — it can trigger a blocking
"choose install type" modal for ambiguous archives, unsafe to risk
unsupervised.

## Stack

- TypeScript, bundled to a single CommonJS `dist/index.js` via `tsup`
- `@modelcontextprotocol/server` + `@modelcontextprotocol/node` — official MCP
  TypeScript SDK v2, implementing the
  [2026-07-28 MCP spec](https://modelcontextprotocol.io/specification/2026-07-28)
  (stateless Streamable HTTP — no `initialize` handshake session or session id)
- `@nexusmods/vortex-api` — Vortex's published extension API
- `classic-level` (optional) — LevelDB reader for the offline `state.v2`
  tools; shipped inside the plugin folder (see
  [Offline reads](#offline-reads-vortex_offline_)) because Vortex never
  installs dependencies into a plugin folder
- `vitest` for tests, `oxlint`/`oxfmt` for lint/format (matches Vortex's own
  toolchain)

## Install

```sh
pnpm install
pnpm run ci               # typecheck + lint + format:check + test + build
pnpm run install-plugin   # copy dist/ (incl. node_modules/classic-level) + info.json into %APPDATA%\vortex\plugins\vortex-mcp
```

Restart Vortex. The MCP server listens on `http://127.0.0.1:3701/mcp`
(override with `VORTEX_MCP_PORT`). `pnpm run build` is `tsup` plus
`scripts/package-classic-level.mjs`, which copies classic-level and its
runtime dependency closure — including the win32-x64 N-API prebuild — into
`dist/node_modules/`, so the installed plugin folder is self-contained
(Vortex loads only that folder; it never runs an install inside it).
`install-plugin` refuses to install a bare `tsup` dist/ that lacks that
prebuild, and accepts `VORTEX_PLUGIN_TARGET_DIR` to override the target
folder (e.g. a temp dir for layout tests). `install-plugin` is a straight
directory copy for local development; `.github/workflows/release.yml`
builds a
versioned zip in the same layout and attaches it to a GitHub Release on
every Conventional-Commit-worthy push to `main` (see
[Release process](#release-process)).

## Connect an MCP client

Streamable HTTP, so most clients connect natively:

```sh
claude mcp add --transport http vortex http://127.0.0.1:3701/mcp
```

If `VORTEX_MCP_TOKEN` is set (see [Safety](#safety)), every request —
including reads — needs the header, or the connection fails outright:

```sh
claude mcp add --transport http vortex http://127.0.0.1:3701/mcp \
  -H "Authorization: Bearer <token>"
```

For a stdio-only client, bridge with the off-the-shelf `mcp-remote`:
`{ "command": "npx", "args": ["-y", "mcp-remote", "http://127.0.0.1:3701/mcp"] }`

## Tools

Read tools are always available. Write tools only exist — `tools/list` won't
even show them — when `VORTEX_MCP_TOKEN` is set (see [Safety](#safety)).

Generated from the live server's actual `tools/list` response — see
[Keeping the tools table in sync](ARCHITECTURE.md#keeping-the-tools-table-in-sync)
— rather than hand-transcribed, so it can't silently drift from the code.

<!-- TOOLS_TABLE_START -->

| Tool                          | Access | What it does                                                                                                                                                                                                              |
| ----------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vortex_describe`             | read   | Discover the live Vortex API surface: callable selector names (for vortex_query, with known caveats in `selectorHints`, e.g. selectorHints.…                                                                              |
| `scan_extension_actions`      | read   | Discover real dispatchable Redux action type strings — and, where recoverable, their payload shape — by scanning every installed extension'…                                                                              |
| `vortex_query`                | read   | Read Vortex state. Two modes: `selector` calls that named vortex-api selector as `(state, ...args)` (e.g. selector='activeProfileId', or se…                                                                              |
| `list_profiles`               | read   | List Vortex profiles (defaults to every game; pass gameId to filter to one), with name, active status, and mod counts — a formatted join vo…                                                                              |
| `list_mods`                   | read   | List mods for a game (defaults to the active game), with friendly names and enabled state for the active profile — a formatted join vortex_…                                                                              |
| `list_load_order`             | read   | List the current Gamebryo/LOOT plugin load order (.esp/.esm/.esl), sorted by index.                                                                                                                                       |
| `get_plugin_details`          | read   | Get the same rich per-plugin info Vortex's own Plugins tab shows — master list, LOOT messages/warnings, dirty-edit status (ITM/UDR), group,…                                                                              |
| `list_categories`             | read   | List a game's mod categories (defaults to the active game), sorted by display order, with a mod count per category — a join vortex_query ca…                                                                              |
| `list_downloads`              | read   | List the download queue/history for a game (defaults to the active game): name, state, progress percent, size, start time, installedModId —…                                                                              |
| `find_stale_downloads`        | read   | Group downloads that came from the SAME Nexus mod page (not the same field list_downloads' installedModId reads — this groups by the Nexus…                                                                               |
| `list_notifications`          | read   | List Vortex's current notifications (errors, warnings, info) — what Vortex itself is currently flagging as a problem, useful for diagnosing…                                                                              |
| `list_mod_rules`              | read   | List a mod's dependency/conflict rules (before/after/requires/conflicts/...), resolving each reference to the target mod's friendly name wh…                                                                              |
| `find_mod_dependents`         | read   | Find every OTHER installed mod whose own rules reference this one — the reverse of list_mod_rules, which only shows rules recorded ON the m…                                                                              |
| `find_mod_by_file`            | read   | Find which installed mod(s) contain a file with this name, by scanning mod staging folders on disk (no reflectable API exposes this).                                                                                     |
| `list_file_conflicts`         | read   | List files provided by more than one currently-enabled mod (for the active/given profile) — the read side of conflict resolution; found by…                                                                               |
| `find_missing_masters`        | read   | Find enabled plugins whose master files aren't themselves enabled — reads each plugin's real TES4 header from the game's Data folder (the B…                                                                              |
| `list_runtime_errors`         | read   | Read recent Papyrus error lines and crash log excerpts from the game's real save-data folder (Documents/My Games/<game>) — Vortex has no co…                                                                              |
| `list_duplicate_mods`         | read   | Find installed mods that look like duplicates or redundant leftovers — never auto-resolved, purely informational (same 'report candidates,…                                                                               |
| `find_stale_mods`             | read   | List DISABLED mods for a profile (defaults to the active one), sorted oldest-disabled first — candidates for actually removing rather than…                                                                               |
| `list_known_mod_conflicts`    | read   | Surfaces real 'conflicts'-type rules Vortex already has recorded on enabled mods (mod.rules — the same field list_mod_rules reads, often po…                                                                              |
| `list_unsolved_conflicts`     | read   | List file conflicts between enabled mods that have NO rule resolving them yet — the read side of Vortex's own conflict-resolution ('Set Rul…                                                                              |
| `find_missing_deployed_files` | read   | Find plugins where Vortex's load-order state, what's actually deployed to the game's Data folder, and what the game's own plugins.txt says…                                                                               |
| `find_orphaned_files`         | read   | Find files Vortex's own deployment manifest (<Data>/vortex.deployment.json — the same bookkeeping Vortex reads for its own Purge) still att…                                                                              |
| `check_nexus_mod_updates`     | read   | Check installed Nexus-sourced mods for available updates via Vortex's own built-in integration and the user's existing Vortex login — no se…                                                                              |
| `list_dialogs`                | read   | List Vortex's currently-open GENERIC modal dialogs (showDialog-based — most confirmation/question/error prompts) — distinct from list_notif…                                                                              |
| `list_external_changes`       | read   | List pending 'external changes' Vortex detected (a deployed file differs from what Vortex itself put there) that are BLOCKING an in-progres…                                                                              |
| `list_ui_dialogs`             | read   | List every modal dialog Vortex's UI is showing right now, read from the screen itself rather than from state, so it covers all of them: sho…                                                                              |
| `vortex_offline_games`        | read   | OFFLINE (no Vortex needed): list games that have mods recorded in Vortex state.v2, with mod counts. Reads a snapshot copy of the LevelDB; state may be up to ~1 minute stale.                                             |
| `vortex_offline_profiles`     | read   | OFFLINE: list Vortex profiles (optionally for one game) and mark the active profile per game. Profile enable state lives in the DB, not on disk folders.                                                                  |
| `vortex_offline_mods`         | read   | OFFLINE: list mods for a game with enabled state for a profile (defaults to the active profile), Nexus id, version, category name, author. Absence from a profile modState means not enabled there. Paginated.            |
| `vortex_offline_load_order`   | read   | OFFLINE: current load order for a profile. Returns plugin order when present, otherwise file-based (archive/redmod) orders Vortex stores per deployer, annotated with kind.                                               |
| `vortex_offline_conflicts`    | read   | OFFLINE: enabled dependency/variant mods most likely to need a conflict check, plus current load-order names. Vortex stores no resolved conflict graph, so true resolution still needs live Vortex or the Nexus API.      |
| `vortex_offline_duplicates`   | read   | OFFLINE: mods installed more than once (same Nexus mod id, multiple installs) or same display name duplicates.                                                                                                            |
| `vortex_offline_stale`        | read   | OFFLINE: mods where the DB knows a newer Nexus version/file than the installed one (attributes.newestVersion/newestFileId vs installed). Heuristic: compare semantically, may have false positives for un-refreshed mods. |
| `vortex_offline_history`      | read   | OFFLINE: recent mod enable/disable actions recorded in Vortex history (undo stack).                                                                                                                                       |
| `vortex_offline_info`         | read   | OFFLINE: game install paths, store, staging dir, game version, deploy state, plus the signed-in Nexus account summary stored in the DB.                                                                                   |
| `switch_profile`              | write  | Switch Vortex to a different profile by id (query list_profiles to find one).                                                                                                                                             |
| `clone_profile`               | write  | Clone an existing profile into a new one (copies its on-disk profile directory — load order, ini tweaks — plus its mod enabled-state), the…                                                                               |
| `vortex_dispatch`             | write  | Dispatch a named Vortex action creator, api.ext function, event, or direct api method — tried in that order.                                                                                                              |
| `act_on_ui_dialog`            | write  | Answer a dialog list_ui_dialogs shows, the way a user would: click its buttons and links, tick checkboxes and radios, pick select options,…                                                                               |
| `poll_listener`               | write  | Read back what a persistent listener registered via vortex_dispatch (onStateChange/onAsync/registerProtocol/registerRepositoryLookup) has c…                                                                              |
| `backup_state`                | write  | Create a full snapshot of Vortex's settings/persistent/app/user state as a JSON file in Vortex's own backup folder (%APPDATA%/vortex/temp/s…                                                                              |
| `set_mods_enabled`            | write  | Enable or disable a set of mods for a profile (defaults to the active profile).                                                                                                                                           |
| `deploy_mods`                 | write  | Deploy the active profile's enabled mods to the game folder — the same operation as Vortex's own Deploy button — and wait until it's really…                                                                              |
| `purge_mods`                  | write  | Purge (undeploy) the active profile's mod files from the game folder — the same operation as Vortex's own Purge button — and wait until it'…                                                                              |
| `launch_game`                 | write  | Launch a game's configured primary tool (e.g. SKSE, or the vanilla exe if none is set) — the same operation as Vortex's own 'Play' button,…                                                                               |
| `vortex_restart`              | write  | Restart Vortex via its own graceful relaunch (same path as Vortex's 'Restart now' button): closes windows and lets Vortex's normal shutdown…                                                                              |

<!-- TOOLS_TABLE_END -->

`vortex_describe`/`vortex_query` are reflection-based read primitives over
the live `@nexusmods/vortex-api` namespace; `vortex_dispatch` extends the
same principle to writes, trying five fallback tiers (action creator,
`api.ext` function, event, direct api method, raw `type:` dispatch) with
no allowlist — the security boundary is the token (see
[Safety](#safety)). See [ARCHITECTURE.md](ARCHITECTURE.md) for the full
design rationale, the fallback-tier order, and where reflection reaches
its limits (including why Nexus mod search isn't supported).

## Release process

`.github/workflows/release.yml`: `semantic-release` reads Conventional
Commit history on every push to `main`, and — if there's anything
releasable — picks the next version, bumps it in `package.json`/`info.json`,
commits that back (`[skip ci]`), tags `vX.Y.Z`, and opens a draft GitHub
Release with the generated changelog as its body. A second job then checks
out that exact tag, runs the full `pnpm run ci` pipeline (whose build step
also packages `dist/node_modules/classic-level/` — the release job's
`cp -r dist/.` picks it up with no workflow change), zips `dist/` +
`info.json` into the same layout `install-plugin` uses, attaches it to the
release, and promotes the release out of draft — only after the asset
exists, so a failed build leaves a hidden draft instead of a
download-less tag.

`.github/workflows/nexus-upload.yml` wraps `alandtse/nexus-workflows`'s
`upload-nexus-official.yml` (the official `Nexus-Mods/upload-action`, Nexus
v3 API). The mod page (`nexus_mod_id` 2263) and file group (`file_group_id` 7907967) both exist and are set as the workflow's defaults. `release.yml` uploads every
new version (secret `UNEX_APIKEY`); a manual run with `dry_run=true` only
reports the planned upload.

## Safety

Bound to `127.0.0.1` only; `localhostHostValidation()` / `localhostOriginValidation()`
(from `@modelcontextprotocol/node`) reject any request whose `Host`/`Origin`
hostname isn't `localhost`/`127.0.0.1`/`[::1]` — this, not the loopback bind
alone, is what stops a DNS-rebinding page from reaching the server as
same-origin.

**Writes fail closed on `VORTEX_MCP_TOKEN`.** With no token set, only the
read tools — every tool marked `read` in the [Tools](#tools) table above —
are ever registered; none of the eleven write tools (`switch_profile`,
`clone_profile`, `vortex_dispatch`, `act_on_ui_dialog`, `poll_listener`,
`backup_state`, `set_mods_enabled`, `deploy_mods`, `purge_mods`,
`launch_game`, `vortex_restart`) exist to call. Set
`VORTEX_MCP_TOKEN` to require `Authorization: Bearer <token>` on every
request (reads included) _and_ unlock the write tools. There is no
per-tool authorization once a token is set — any client holding it has
full write privileges, including `vortex_restart` (kills and relaunches
the whole app), and — via `vortex_dispatch` — every Redux action,
`api.ext` function, event, and direct api method Vortex has, including
ones that touch game/install paths, extensions, and credentials. This is
deliberate: the token represents the same trust a human already has at
Vortex's own UI. Acceptable for a local single-user tool; do not bind this
to a non-loopback address, and treat the token like any other local
secret.

**One exception to "no per-tool restriction": `state.confidential` (the
Nexus API key or OAuth credential Vortex itself stores) is redacted out of
every `vortex_query` response, token or no token.** Redaction happens in
`mcpServer.ts`'s `jsonText` — the one funnel every tool response already
serializes through — by provenance: anything sourced from the live
`state.confidential` subtree (matched structurally for objects, by value
for a freshly-computed string like `apiKey`'s return) becomes
`"[redacted: state.confidential]"` before it's ever written to the wire.
Selectors that legitimately derive a non-secret fact from that subtree
(`isLoggedIn`) are unaffected — the redaction runs on the _output_, after
the selector already ran on real state. This is a token-independent
invariant: a human at Vortex's own UI can't read their stored credential
back out as plaintext either. `vortex_dispatch` can still _write_ new
credentials (`setUserAPIKey`, `nexusRequestNexusLogin`, …) — the boundary
is specifically on reading one back out.

**Writes can optionally guard against a stale assumption about what's
currently active.** `switch_profile`, `set_mods_enabled`, `deploy_mods`,
`purge_mods`, `launch_game`, and `vortex_dispatch` all accept optional
`expectedActiveProfileId`/`expectedActiveGameId` params; when set, the
write throws immediately — before touching anything — if the live active
profile/game no longer matches what the caller last observed, instead of
silently proceeding against whatever's active now. Opt-in and additive:
omit them and behavior is unchanged.

## License

GPL-3.0-only, matching Vortex core and `@nexusmods/vortex-api` (both
GPL-3.0-only with no extension-linking exception).

---

## nexus-vortex-mcp merge notes

This copy is vendored into the `m1nuzz/nexus-vortex-mcp` monorepo
(`packages/vortex-extension/`). Local additions on top of upstream v1.2.0:

- `src/bridgeFile.ts` writes loopback discovery files
  (`nexus-vortex-mcp.json`, and the iheanyi-style `nexusmods-mcp/bridge.json`
  when `VORTEX_MCP_TOKEN` is a 64-char hex string) when the MCP server starts.
- `src/bridgeRpc.ts` — the iheanyi bridge RPC surface (below).
- `src/offlineState.ts` — offline `state.v2` reads (below).

### Bridge RPC (`POST /rpc`)

The same HTTP server/port as MCP (default `http://127.0.0.1:3701`, override
with `VORTEX_MCP_PORT`) also serves the iheanyi-compatible bridge contract:
`POST /rpc` with `{operation, input}` → `{result}` or
`{error: {code, message}}`, 64 KiB body cap, loopback-Host/no-Origin checks,
and the shared `VORTEX_MCP_TOKEN` bearer (constant-time compared). With no
token configured the bridge fails closed (401) — there is no unauthenticated
mutation path. Operations: `nexus_account`, `nexus_games`, `nexus_mod`,
`nexus_mod_files`, `nexus_mod_feed`, `nexus_download_links`, `nexus_v3_mod`,
`nexus_v3_files`, `nexus_v3_file_version`, `nexus_v3_dependencies` (via
`api.ext.nexus*` when available, else a fixed-host HTTPS fallback using the
Vortex session, credentials never returned), plus `vortex_status`,
`vortex_games`, `vortex_profiles`, `vortex_mods`, `vortex_downloads`, and the
mutations `vortex_download_mod`, `vortex_install_download`,
`vortex_set_mod_enabled`, `vortex_deploy`, `vortex_remove_mod`, which return
async job IDs pollable via `vortex_job` (one mutation at a time, in-memory,
lost on Vortex restart — never resubmit an unfinished job). Mutations reuse
this extension's own control layer (`setModsEnabled`/`deployMods` guards and
the `__CALLBACK__` event convention) rather than a second emit path.

Attribution: protocol, schemas, and job model adapted from the MIT-licensed
iheanyi/nexusmods-mcp (Iheanyi Ekechukwu) — see the header of
`src/bridgeRpc.ts`, which carries the MIT notice. This package remains
GPL-3.0-only as a whole.

### Offline reads (`vortex_offline_*`)

Nine read-only MCP tools (table above) read a snapshot copy of Vortex's
`state.v2` LevelDB directly, so profile/mod/load-order reads work while
Vortex is closed. The live directory is never opened (opening it, even
read-only, triggers WAL recovery and rewrites it) — each call copies to a
temp dir, opens the copy, and discards it; data may lag live state by about
a minute. Location resolves from `VORTEX_STATE_DIR`, else the platform
Vortex userData dir (`%APPDATA%\Vortex\state.v2` on Windows).

Attribution: adapted from the MIT-licensed bimoalfarrabi/vortex-nexus-mcp
fork (itself a fork of iheanyi/nexusmods-mcp) `src/state.ts`/`src/offline.ts`
— see the header of `src/offlineState.ts`. Reading the real LevelDB needs
the optional native `classic-level` dependency (declared in
`optionalDependencies`, dynamically imported only when an offline tool
runs). It is packaged, not just declared: `pnpm run build` runs
`scripts/package-classic-level.mjs` after tsup, which copies classic-level
plus its full runtime dependency closure (abstract-level, module-error,
node-gyp-build, …) into `dist/node_modules/`, keeping only the win32-x64
prebuild — so `install-plugin` (and the release zip, which copies all of
`dist/`) installs a self-contained plugin folder with the native module
beside `index.js`. classic-level 3.x prebuilds are N-API builds
(`prebuildify --napi`): the single `prebuilds/win32-x64/classic-level.node`
is not tied to one Electron ABI and loads anywhere the runtime's N-API
version is new enough — Vortex 2.12.0 ships Electron 45.4.1 embedding
Node 24.22.3 (N-API 10), well above the prebuild's Node 18-era target. The
loader still fails soft: if the module is missing or mismatched (e.g. a
non-win32-x64 Vortex, for which no prebuild is shipped), the tools return a
clear `offline_unavailable` error naming the runtime instead of failing
extension load; the pure parser itself is covered by synthetic-fixture
tests, and `src/offlinePackaging.test.ts` proves the packaged layout
resolves and loads classic-level. Live verification inside real Vortex
(Electron) is the remaining manual check.

### MERGE-ROADMAP

Remaining integration steps (full detail in the monorepo README,
"Extension merge roadmap"):

1. ~~Iheanyi `POST /rpc` bridge alongside MCP~~ — done (`src/bridgeRpc.ts`).
2. Let the facade discover the endpoint from the bridge files
   (`VORTEX_BRIDGE_FILE`, `%APPDATA%/Vortex/nexus-vortex-mcp/...`) instead
   of env-only configuration. (Facade-side; not changed here.)
3. ~~Offline read-only `state.v2` access~~ — done (`src/offlineState.ts`,
   `vortex_offline_*`), including `classic-level` packaging (above).
4. Package merged releases independently of upstream tags, including
   bundling the `classic-level` prebuild — done locally
   (`scripts/package-classic-level.mjs`, win32-x64 N-API prebuild for
   Vortex 2.12.0's Electron 45.4.1 / Node 24.22.3); verifying it loads
   inside real Vortex's Electron is the remaining live check.
