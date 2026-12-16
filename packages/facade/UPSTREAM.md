# Upstream: facade sources

This package is a TypeScript port. No Python runs at runtime.

## Talya1412/nexus-mcp (MIT) — primary source

- Source repo: <https://github.com/Talya1412/nexus-mcp>
- License: MIT, `LICENSE.upstream-talya1412` in this directory
- Snapshot: local clone at commit `e1f9829` ("ci: bump upload-artifact to v7
  (node24) - drop Node 20 deprecation warning"), package version 1.4.1
- Taken from it:
  - The 140-tool registry (names, descriptions, input schemas, annotations)
    extracted to `tests/fixtures/talya-manifest.json`
  - GraphQL query texts and field lists (`nexus_mcp/_core.py`,
    `nexus_mcp/tools/v2_search.py`, `v2_content.py`, literal queries in
    `v2_account.py` / `v2_admin.py` / `v2_interactions.py` / `v2_misc.py`)
  - REST v1 paths and parameter handling (`nexus_mcp/tools/v1_rest.py`)
  - TTL cache policy, rate-limit snapshot, error hints (ported to
    `src/nexus-client.ts`)
  - OAuth2 PKCE + token-file flow (`nexus_mcp/_core.py`, `tools/oauth.py`;
    ported to `src/oauth.ts` + `nexus_oauth_*` handlers in `src/hand.ts`)
- Generated dispatch descriptors (`src/generated/tools.json`) are produced by
  `scripts/generate_tools.py` at the repository root, which classifies each
  tool as hand-ported, generic REST, generic GraphQL, inline-args GraphQL,
  game-id two-step, or pending. Regenerate with:

  ```
  python scripts/generate_tools.py --manifest packages/facade/tests/fixtures/talya-manifest.json --sources-dir <nexus-mcp checkout>/nexus_mcp
  ```

## iheanyi/nexusmods-mcp (MIT) — bridge/tool concepts

- Source repo: <https://github.com/iheanyi/nexusmods-mcp>
- License: MIT, `LICENSE.upstream-iheanyi` in this directory
- Snapshot reviewed: local clone at commit `884631d`
- Used as design input (no code copied into the facade):
  - `bridge.json` discovery (extension writes `{version, port, token}`;
    clients read it) — implemented on the extension side in
    `packages/vortex-extension/src/bridgeFile.ts`
  - Vortex-facing tool shapes (`vortex_deploy`, `vortex_set_mod_enabled`,
    job polling) adapted to the alandtse extension's MCP tool surface in
    `src/vortex-proxy.ts`
  - MCP SDK v2 usage patterns (`@modelcontextprotocol/server` stdio +
    `registerTool` with zod schemas)
