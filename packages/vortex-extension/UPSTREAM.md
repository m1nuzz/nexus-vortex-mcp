# Upstream: vortex-extension

## alandtse/vortex-mcp (GPL-3.0-only) — vendored base

- Source repo: <https://github.com/alandtse/vortex-mcp>
- License: GPL-3.0-only (`LICENSE.md` in this directory, unchanged)
- Version: 1.2.0 (`package.json` `version`), snapshot at local clone commit
  `e03a254` ("ci: always upload releases to Nexus (#14)")
- Prebuilt release zip `vortex-mcp-v1.2.0.zip` exists upstream; this package
  vendors the *source* tree instead (no nested `.git`, no `node_modules`).

Local changes on top of the vendored snapshot (all in this GPL package):

- `src/bridgeFile.ts` (new): writes loopback discovery files when the MCP
  server starts — `nexus-vortex-mcp.json` always, and the iheanyi-style
  `nexusmods-mcp/bridge.json` (`{version, port, token}`) when
  `VORTEX_MCP_TOKEN` is a 64-char hex string. Advertises the existing
  endpoint only; starts no extra server and invents no token.
- `src/mcpServer.ts`: calls `writeBridgeFiles(PORT, TOKEN)` in the listen
  callback (best-effort, logged on failure) and imports the new module.

Everything else is upstream alandtse/vortex-mcp v1.2.0 as-is. The MIT facade
(`packages/facade/`) never imports this package; it talks to it over HTTP
MCP at `http://127.0.0.1:3701/mcp` (configurable). See "Extension merge
roadmap" in the repository `README.md` for the remaining integration steps
(iheanyi RPC bridge surface, bimo offline `state.v2` reading).
