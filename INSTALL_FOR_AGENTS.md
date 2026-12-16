# INSTALL_FOR_AGENTS.md — nexus-vortex-mcp setup without GUI clicking

Step-by-step instructions an AI agent (or a human following a script) can execute
on Windows. The only step that cannot be fully automated is restarting Vortex
itself: the extension loads at Vortex startup and must read the new
`VORTEX_MCP_TOKEN` from the environment, so Vortex has to be quit and relaunched
by whoever controls that desktop session.

Everything here mirrors `setup.ps1` at the repository root. Prefer running the
script; the manual commands below are the same steps, spelled out.

## What gets installed

| Piece | Path | Runtime |
| --- | --- | --- |
| Facade (MIT) — MCP server for OpenCode/Claude/Codex, stdio by default | `packages\facade\dist\cli.js` (built) | Node.js, launched by the MCP client, never by hand in normal use |
| Vortex extension (GPL-3.0-only) — HTTP MCP endpoint inside Vortex | copied to `%APPDATA%\Vortex\plugins\vortex-mcp\` | inside Vortex, listens on `http://127.0.0.1:3701/mcp` |
| Shared secret for Vortex write tools | User environment variable `VORTEX_MCP_TOKEN` (64 hex chars) | read by Vortex at startup and by the facade at launch |

Tool surface after setup: **157 tools** = 140 `nexus_*` + 8 `vortex_*` +
9 `vortex_offline_*` (facade-local offline `state.v2` reads; the extension
registers the same 9 names on its own endpoint).
See [docs/TOOLS.md](docs/TOOLS.md) for the catalog and
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for how the pieces connect.

## Prerequisites

- **Node.js >= 22** — hard requirement of the facade and the root workspace
  (`engines.node >=22` in root `package.json` and `packages/facade/package.json`).
  The Vortex extension alone only needs >= 20, but build both with one Node, so use >= 22.
- **npm** (ships with Node.js) — used for the facade workspace.
- **pnpm** — used only for the extension. `setup.ps1` falls back to Corepack
  (`corepack enable`, `corepack prepare pnpm@9.15.0 --activate`; 9.15.0 is the
  `packageManager` pinned in `packages/vortex-extension/package.json`).
- **Vortex** installed — only needed for the extension half and for any `vortex_*` tool.
  The facade and its `nexus_*` tools work without Vortex running.
- **A Nexus Mods API key** (`NEXUS_API_KEY`) — only needed for live `nexus_*` calls.
  `tools/list` and all verification below work without one. Never commit this key anywhere.

Check versions first:

```powershell
node --version    # expect v22.x or newer (developed on Node 24)
npm --version
pnpm --version    # may fail before setup.ps1 enables Corepack; that is fine
```

## Step 1 — Get the repo

```powershell
git clone https://github.com/m1nuzz/nexus-vortex-mcp.git C:\path\to\nexus-vortex-mcp
Set-Location C:\path\to\nexus-vortex-mcp
```

## Step 2 — Build everything and install the extension (one command)

```powershell
powershell -ExecutionPolicy Bypass -File .\setup.ps1
```

`-ExecutionPolicy Bypass` applies to that one invocation only; it does not change
the machine policy. The script is idempotent — re-running it is safe.

What it does, in order:

1. Verifies Node >= 22 and npm; resolves pnpm (Corepack fallback).
2. Facade, at the repo root (npm workspace, member `packages/facade`):
   `npm install --ignore-scripts`, then `npm run build`
   (root `build` delegates to the facade workspace build, `tsc -p tsconfig.build.json`).
   Verifies `packages\facade\dist\cli.js` exists.
3. Extension, in `packages\vortex-extension`:
   `pnpm install --frozen-lockfile`, then `pnpm run build` (tsup).
   Verifies `dist\index.js` exists.
4. Installs the extension with its own script:
   `node scripts/install-local.mjs` — copies `dist/` + `info.json` into
   `%APPDATA%\Vortex\plugins\vortex-mcp\` (plugin id `vortex-mcp` comes from
   `info.json`). Verifies `index.js` and `info.json` landed there.
5. Token: if the **User** environment variable `VORTEX_MCP_TOKEN` is unset, generates
   32 random bytes (64 lowercase hex chars), persists it with
   `[Environment]::SetEnvironmentVariable('VORTEX_MCP_TOKEN', $token, 'User')`,
   and reads it back to confirm. If a token is already set, it is kept unchanged
   (the value is never printed by the script).

Manual equivalent (if you cannot run the script):

```powershell
Set-Location C:\path\to\nexus-vortex-mcp
npm install --ignore-scripts
npm run build
Test-Path .\packages\facade\dist\cli.js        # expect: True

Set-Location .\packages\vortex-extension
pnpm install --frozen-lockfile
pnpm run build
node scripts\install-local.mjs
Test-Path "$env:APPDATA\Vortex\plugins\vortex-mcp\index.js"   # expect: True
Set-Location ..\..
```

Token generation, manually (only if the User variable is empty):

```powershell
if (-not [Environment]::GetEnvironmentVariable('VORTEX_MCP_TOKEN', 'User')) {
    $bytes = New-Object byte[] 32
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    $token = ($bytes | ForEach-Object { $_.ToString('x2') }) -join ''
    [Environment]::SetEnvironmentVariable('VORTEX_MCP_TOKEN', $token, 'User')
}
[Environment]::GetEnvironmentVariable('VORTEX_MCP_TOKEN', 'User')   # 64 hex chars; do not log this value into shared reports
```

Note: terminals and apps that were already open do **not** pick up a new User
variable. Open a fresh PowerShell window (or explicitly load it, see Step 5)
before verifying.

## Step 3 — Wire the MCP client

`opencode.example.json` at the repo root is a ready OpenCode example. Merge its
`mcp."nexus-vortex"` object into your OpenCode config
(`%USERPROFILE%\.config\opencode\opencode.jsonc` on this machine), then:

- Replace the placeholder path in `command` with the real
  `...\nexus-vortex-mcp\packages\facade\dist\cli.js` path.
- Set `NEXUS_API_KEY` to your Nexus personal API key (or use OAuth instead;
  see `packages/facade/.env.example`). This is your secret — client config only.
- `VORTEX_MCP_TOKEN` in the example uses the `{env:VORTEX_MCP_TOKEN}` placeholder
  style. If your OpenCode build does not expand `{env:...}` inside
  `mcp.*.environment` (symptom: `vortex_*` calls fail with 401/unavailable),
  paste the literal User-variable value there instead — same value the extension
  was started with. Claude Desktop and Codex equivalents are in the root `README.md`.

Restart the MCP client (OpenCode/Claude/Codex) after editing config, so the
facade process inherits the current User environment.

## Step 4 — Restart Vortex (the one manual step)

Quit Vortex completely (exit the application — closing the window may only
minimize it to the tray) and relaunch it. Then wait until the Vortex UI has
fully loaded. This is required so that:

- Vortex scans `%APPDATA%\Vortex\plugins\vortex-mcp\` and loads the extension, and
- the extension process reads the User-level `VORTEX_MCP_TOKEN`
  (without it, write tools stay disabled — fail closed — even though reads work).

There is no supported headless "reload extensions" command in this setup;
do not try to kill/restart Vortex from a script unless the user explicitly owns
that desktop session and accepts the disruption.

## Step 5 — Verify (all commands are agent-runnable)

Run these in a **fresh** PowerShell window so the User token is present.

### 5a. Port 3701 is listening

```powershell
Get-NetTCPConnection -LocalPort 3701 -State Listen |
    Select-Object LocalAddress, LocalPort, OwningProcess
(Get-Process -Id (Get-NetTCPConnection -LocalPort 3701 -State Listen |
    Select-Object -First 1).OwningProcess).ProcessName
```

Expect a listening socket on `127.0.0.1:3701` owned by the Vortex process.

### 5b. Bridge descriptor was written

```powershell
Get-Content "$env:APPDATA\Vortex\nexus-vortex-mcp\nexus-vortex-mcp.json"
```

Expect `{ "version": 1, "port": 3701, "url": "http://127.0.0.1:3701/mcp", "tokenConfigured": true }`
when a token is configured. (The extension writes this descriptor on every start;
for a 64-hex token it additionally writes
`%APPDATA%\Vortex\nexusmods-mcp\bridge.json` with `{version, port, token}`.)

### 5c. Extension answers MCP `initialize` over HTTP

Use `curl.exe` explicitly — in Windows PowerShell, bare `curl` is an alias for
`Invoke-WebRequest`, not the real curl.

```powershell
# Load the User token into this (fresh) shell if needed:
if (-not $env:VORTEX_MCP_TOKEN) {
    $env:VORTEX_MCP_TOKEN = [Environment]::GetEnvironmentVariable('VORTEX_MCP_TOKEN', 'User')
}

curl.exe -s -X POST http://127.0.0.1:3701/mcp `
    -H "Content-Type: application/json" `
    -H "Accept: application/json, text/event-stream" `
    -H "Authorization: Bearer $env:VORTEX_MCP_TOKEN" `
    --data-raw '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"smoke","version":"0.1.0"}}}'
```

Expect a JSON-RPC result (capabilities/serverInfo), possibly as an SSE `data:` frame.
On the stateless transport this `initialize` is advisory — the facade itself treats
it as best-effort and sends `tools/call` right after. When the extension was started
**without** a token, omit the `Authorization` header (reads are open, writes disabled).

Optional next call — the extension tool behind the facade's `vortex_status`:

```powershell
curl.exe -s -X POST http://127.0.0.1:3701/mcp `
    -H "Content-Type: application/json" `
    -H "Accept: application/json, text/event-stream" `
    -H "Authorization: Bearer $env:VORTEX_MCP_TOKEN" `
    --data-raw '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"vortex_describe","arguments":{}}}'
```

### 5c-ii. Extension `vortex_offline_*` tool answers over HTTP

Same endpoint and headers as 5c. `vortex_offline_info` needs a `gameId`
(Vortex slug) — this example uses `skyrimse`; swap in a slug from your install
(`vortex_offline_games` lists them). Send `initialize` first, then the call:

```powershell
curl.exe -s -X POST http://127.0.0.1:3701/mcp `
    -H "Content-Type: application/json" `
    -H "Accept: application/json, text/event-stream" `
    -H "Authorization: Bearer $env:VORTEX_MCP_TOKEN" `
    --data-raw '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"smoke","version":"0.1.0"}}}'

curl.exe -s -X POST http://127.0.0.1:3701/mcp `
    -H "Content-Type: application/json" `
    -H "Accept: application/json, text/event-stream" `
    -H "Authorization: Bearer $env:VORTEX_MCP_TOKEN" `
    --data-raw '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"vortex_offline_info","arguments":{"gameId":"skyrimse"}}}'
```

Expect HTTP 200 with a JSON-RPC result whose text content is a JSON object
containing `source`, `gameId`, `path`, `store`, `installPath`, `gameVersion`,
`deployCounter`, `needToDeploy`, and `account` (`name`, `userId`, `isPremium`,
`isSupporter`). `source` is `"state.v2 snapshot"` when the snapshot copy was
read; with Vortex running and `state.v2` locked, the extension falls back to
the live Vortex API and labels `source` accordingly — success either way.
Failure shapes: `missing_game` when `gameId` is omitted/empty, and
`Could not snapshot Vortex state …` (see Troubleshooting) if neither the
snapshot nor the live fallback can answer.

### 5d. Facade stdio smoke test (`tools/list` via Node)

This mirrors `packages/facade/tests/smoke.test.ts` exactly (same framing and
`protocolVersion`). It needs no Nexus key and no Vortex.

```powershell
$smoke = Join-Path $env:TEMP 'nexus-vortex-smoke.mjs'
@'
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

const cli = process.argv[2];
if (!cli || !existsSync(cli)) {
  console.error(`facade entry not found: ${cli} (run npm run build at the repo root first)`);
  process.exit(1);
}
const proc = spawn(process.execPath, [cli], { stdio: ['pipe', 'pipe', 'pipe'] });
let out = '';
proc.stdout.on('data', (d) => { out += d.toString(); });
const send = (o) => proc.stdin.write(`${JSON.stringify(o)}\n`);
send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } } });
send({ jsonrpc: '2.0', method: 'notifications/initialized' });
send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });

const deadline = Date.now() + 20_000;
let tools;
while (Date.now() < deadline && !tools) {
  for (const line of out.split('\n')) {
    if (!line.trim()) continue;
    try {
      const msg = JSON.parse(line);
      if (msg.id === 2) tools = msg.result?.tools;
    } catch { /* partial line */ }
  }
  if (!tools) await new Promise((r) => setTimeout(r, 200));
}
proc.kill();
if (!tools) { console.error('no tools/list response within 20s'); process.exit(1); }
const nexus = tools.filter((t) => t.name.startsWith('nexus_')).length;
const vortex = tools.filter((t) => t.name.startsWith('vortex_')).length;
console.log(`total=${tools.length} nexus_*=${nexus} vortex_*=${vortex}`);
console.log(`has nexus_search_mods: ${tools.some((t) => t.name === 'nexus_search_mods')}`);
console.log(`has vortex_deploy: ${tools.some((t) => t.name === 'vortex_deploy')}`);
if (tools.length !== 157 || nexus !== 140 || vortex !== 17) process.exit(1);
console.log('SMOKE OK');
'@ | Set-Content -LiteralPath $smoke -Encoding UTF8

node $smoke "C:\path\to\nexus-vortex-mcp\packages\facade\dist\cli.js"
```

Expect:

```
total=157 nexus_*=140 vortex_*=17
has nexus_search_mods: true
has vortex_deploy: true
SMOKE OK
```

(`vortex_*=17` counts the 8 proxied `vortex_*` tools plus the 9
`vortex_offline_*` tools, whose names also start with `vortex_`.)

### 5e. Optional end-to-end check through the facade

With Vortex running and both sides sharing the token, call `vortex_status`
(or any read tool such as `vortex_list_profiles`) from your MCP client.
Expect a reachable summary instead of a "Vortex extension unavailable" error.
A live `nexus_validate_key` call additionally needs a real `NEXUS_API_KEY`
in the facade environment; skip it when no key is configured.

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| `Get-NetTCPConnection -LocalPort 3701` shows nothing | Vortex is not running, the extension did not load, or the extension failed to start (e.g. port taken) | Fully restart Vortex (Step 4); check the plugin files exist (below); retry 5a |
| Port 3701 already in use by another process | Something else owns the port, or a second Vortex/extension instance | Identify the owner with the `Get-Process` snippet in 5a. Either free the port, or set `VORTEX_MCP_PORT` to a free port **on both sides** (User env for Vortex — then restart Vortex — and in the facade's client config) |
| `vortex_*` tools return "Vortex extension unavailable at http://127.0.0.1:3701/mcp" | Facade cannot reach the extension: Vortex closed, wrong port in facade env, or extension down | Read the real port from the descriptor (5b) and align `VORTEX_MCP_URL`/`VORTEX_MCP_PORT` in the client config; restart the MCP client. The facade reports this as a tool error and never crashes |
| HTTP 401 / token mismatch on write tools (reads may also fail) | Extension requires `Authorization: Bearer <token>` on every request once a token is configured, but the facade presented a different or literal-placeholder token | Compare both sides: facade env `VORTEX_MCP_TOKEN` must equal the User value Vortex started with. If the config contains the literal text `{env:VORTEX_MCP_TOKEN}`, your client did not expand it — paste the literal token instead. Restart **both** Vortex and the MCP client after changing it |
| Reads work, `vortex_set_enabled`/`vortex_deploy` refuse | Write tier disabled: Vortex was started before the token existed (or without it) — by design, fail closed | Fully restart Vortex; confirm 5b shows `"tokenConfigured": true` |
| Extension not loading in Vortex | Plugin files missing/stale, or installed while Vortex was running | Re-run `setup.ps1` (or Step 2 manually); verify `%APPDATA%\Vortex\plugins\vortex-mcp\index.js` + `info.json` exist; fully restart Vortex; check the Vortex console/log output for extension errors |
| Descriptor `nexus-vortex-mcp.json` missing | Extension server never started (Vortex closed, plugin not loaded, or start failed — e.g. port busy) | Fix the load/start problem above, restart Vortex, re-check 5b. For portable/sandboxed Vortex installs the user-data dir may not be `%APPDATA%\Vortex` — locate the actual Vortex user-data folder instead of assuming |
| `nexusmods-mcp\bridge.json` missing (but the nexus descriptor exists) | Normal when the token is not a 64-char hex string | Only 64-hex tokens produce the iheanyi-style `bridge.json`. Regenerate per Step 2 if you need it |
| `node` version errors during build | Node older than 22 | Upgrade to Node >= 22 and re-run `setup.ps1` |
| `pnpm` not found | pnpm never installed; Corepack disabled | `corepack enable` then `corepack prepare pnpm@9.15.0 --activate`, or `npm install -g pnpm@9.15.0`; open a new terminal and re-run |
| `packages\facade\dist\cli.js` missing | Facade never built | Run `npm install --ignore-scripts` then `npm run build` at the repo root (Step 2) |
| Smoke test 5d times out / wrong counts | Stale or partial build | Rebuild (above) and re-run; counts must be exactly 157 / 140 / 17 (17 = 8 `vortex_*` + 9 `vortex_offline_*`) |
| `Could not snapshot Vortex state` from a `vortex_offline_*` tool | Running Vortex holds the `state.v2` LevelDB lock (active WAL/`MANIFEST`), so the snapshot copy cannot be taken. Extension `vortex_offline_*` should fall back to live Vortex API state and label `source` accordingly; facade-local `vortex_offline_*` has no live fallback and errors clearly while Vortex runs | Extension path: if you still see this error, the installed extension is stale — rebuild/reinstall it (Step 2) and fully restart Vortex, then re-run 5c-ii. Facade-local path: close Vortex and retry, or use the live `vortex_*` tools (e.g. `vortex_list_mods`) while Vortex is running |

## Undo / rollback

```powershell
# Remove the installed extension copy (takes effect after Vortex restart):
Remove-Item -Recurse -Force "$env:APPDATA\Vortex\plugins\vortex-mcp"
# Remove the persisted token:
[Environment]::SetEnvironmentVariable('VORTEX_MCP_TOKEN', $null, 'User')
```

Also remove the `nexus-vortex` entry from your MCP client config and restart the
client. `node_modules` and `dist/` inside the repo can be deleted/regenerated at
any time by re-running `setup.ps1`.

## Security notes

- The extension binds loopback only (`127.0.0.1:3701`). Do not port-forward it.
- `VORTEX_MCP_TOKEN` lives in the User environment and in client config only.
  Never commit it, and redact it from any log/report you share.
- `NEXUS_API_KEY` is a personal Nexus secret with the same handling rules.
- Write-tier Vortex tools (`vortex_set_enabled`, `vortex_deploy`) require the
  token on both sides; without it the extension stays read-only by design.
