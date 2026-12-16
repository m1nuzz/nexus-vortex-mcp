# Upstream: vortex-extension

## alandtse/vortex-mcp (GPL-3.0-only) — vendored base

- Source repo: <https://github.com/alandtse/vortex-mcp>
- License: GPL-3.0-only (`LICENSE.md` in this directory, unchanged)
- Version: 1.2.0 (`package.json` `version`), snapshot at local clone commit
  `e03a254` ("ci: always upload releases to Nexus (#14)")
- Prebuilt release zip `vortex-mcp-v1.2.0.zip` exists upstream; this package
  vendors the _source_ tree instead (no nested `.git`, no `node_modules`).

Local changes on top of the vendored snapshot (all in this GPL package):

- `src/bridgeFile.ts` (new): writes loopback discovery files when the MCP
  server starts — `nexus-vortex-mcp.json` always, and the iheanyi-style
  `nexusmods-mcp/bridge.json` (`{version, port, token}`) when
  `VORTEX_MCP_TOKEN` is a 64-char hex string. Advertises the existing
  endpoint only; starts no extra server and invents no token.
- `src/bridgeRpc.ts` (new): iheanyi-compatible `POST /rpc` bridge surface
  served from the same HTTP server/port/token as MCP (default 3701), with
  the upstream async job model. Adapted from MIT-licensed
  iheanyi/nexusmods-mcp (`vortex-extension/{bridge,operations,jobs,types}.ts`,
  `src/{operations,nexus,errors,security}.ts`); MIT notice and per-file
  attribution in the module header. Mutations delegate to this package's
  `vortexControl` (`setModsEnabled`, `deployMods`, `dispatchAction`).
- `src/offlineState.ts` (new): read-only `state.v2` LevelDB snapshot parser
  exposed as `vortex_offline_*` MCP tools. Adapted from MIT-licensed
  bimoalfarrabi/vortex-nexus-mcp `src/state.ts` + `src/offline.ts`
  (commit `cbe7877`); MIT notice in the module header. The live DB is read
  via a snapshot copy and an optional, dynamically imported `classic-level`
  native dependency (see README). The loader tries standard resolution,
  then an explicit `node_modules/classic-level/index.js` path relative to
  the bundle, and only then fails soft with `offline_unavailable`.
- `src/mcpServer.ts`: calls `writeBridgeFiles(PORT, TOKEN)` in the listen
  callback (best-effort, logged on failure); routes `POST /rpc` to the
  bridge handler on the same server; registers the nine offline read tools.
- `package.json`/`pnpm-lock.yaml`: adds `classic-level` as an optional
  dependency. `tsup.config.ts`: marks it external (never bundled into
  `index.js`). `src/classic-level.d.ts`: minimal typings so typecheck works
  when the optional native package is absent.
- `scripts/package-classic-level.mjs` (new): post-tsup build step (wired
  into `pnpm run build`) that copies classic-level plus its runtime
  dependency closure into `dist/node_modules/`, keeping only the win32-x64
  N-API prebuild (classic-level 3.x is a `prebuildify --napi` build, so one
  binary serves Node and Electron — targeted at Vortex 2.12.0's Electron
  45.4.1 / Node 24.22.3). `scripts/install-local.mjs` refuses to install a
  `dist/` missing that prebuild and clears stale `node_modules` in the
  target plugin folder first. `src/offlinePackaging.test.ts` proves the
  packaged layout resolves/loads classic-level.

Everything else is upstream alandtse/vortex-mcp v1.2.0 as-is. The MIT facade
(`packages/facade/`) never imports this package; it talks to it over HTTP
MCP at `http://127.0.0.1:3701/mcp` (configurable) and, for iheanyi-style
clients, `POST /rpc` on the same origin. See "Extension merge roadmap" in
the repository `README.md` for the remaining integration steps (facade
bridge-file discovery, independent merged packaging — the `classic-level`
prebuild is now packaged by the build, pending live Electron verification).
