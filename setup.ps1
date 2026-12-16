<#
.SYNOPSIS
    Idempotent Windows setup for nexus-vortex-mcp (facade + Vortex extension).

.DESCRIPTION
    Safe to re-run: every step either no-ops or overwrites its own output.

    1. Checks Node.js >= 22 (the facade and the root workspace declare
       engines.node >=22 in their package.json files; the Vortex extension
       alone only needs >=20) and npm.
    2. Ensures pnpm, falling back to Corepack (pnpm@9.15.0, the version the
       extension declares in its packageManager field).
    3. Builds the MIT facade from the repository root workspace:
       npm install --ignore-scripts, then npm run build
       (the root build script delegates to the facade workspace build,
       "tsc -p tsconfig.build.json", emitting packages/facade/dist/cli.js).
    4. Builds the GPL-3.0-only Vortex extension in packages/vortex-extension:
       pnpm install --frozen-lockfile, then pnpm run build (tsup).
    5. Installs the built extension into
       %APPDATA%\Vortex\plugins\vortex-mcp using the extension's own
       "node scripts/install-local.mjs" (copies dist/ + info.json).
    6. Generates a 64-hex-character VORTEX_MCP_TOKEN and persists it as a
       User environment variable, but ONLY if one is not already set.
       An existing token is never overwritten.

    This script does NOT restart Vortex, does NOT touch NEXUS_API_KEY,
    and does NOT edit any MCP client configuration. It prints the exact
    next steps instead. See INSTALL_FOR_AGENTS.md for the full manual
    equivalent and verification commands.

.PARAMETER RepoRoot
    Repository root. Defaults to the directory containing this script,
    which is the repository root when setup.ps1 sits at the repo root.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\setup.ps1
#>
[CmdletBinding()]
param(
    [string]$RepoRoot = $PSScriptRoot
)

$ErrorActionPreference = 'Stop'

function Write-Step {
    param([string]$Message)
    Write-Host ""
    Write-Host "==> $Message" -ForegroundColor Cyan
}

function Invoke-Checked {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [Parameter(Mandatory = $true)][string[]]$ArgumentList,
        [Parameter(Mandatory = $true)][string]$WorkingDirectory,
        [Parameter(Mandatory = $true)][string]$StepName
    )
    Write-Host ("    " + $StepName + ": " + $FilePath + " " + ($ArgumentList -join ' '))
    Push-Location -LiteralPath $WorkingDirectory
    try {
        & $FilePath @ArgumentList
        if ($LASTEXITCODE -ne 0) {
            throw "$StepName failed with exit code $LASTEXITCODE ($FilePath $($ArgumentList -join ' ') in $WorkingDirectory)."
        }
    }
    finally {
        Pop-Location
    }
}

# ---------------------------------------------------------------------------
# 0. Resolve and validate the repository layout
# ---------------------------------------------------------------------------
if ([string]::IsNullOrWhiteSpace($RepoRoot)) {
    $RepoRoot = $PSScriptRoot
}
if ([string]::IsNullOrWhiteSpace($RepoRoot)) {
    throw "RepoRoot could not be determined. Pass it explicitly, e.g. -RepoRoot 'C:\path\to\nexus-vortex-mcp'."
}
$RepoRoot = [System.IO.Path]::GetFullPath($RepoRoot)

$facadeDir = Join-Path $RepoRoot 'packages\facade'
$extensionDir = Join-Path $RepoRoot 'packages\vortex-extension'
$facadeCli = Join-Path $facadeDir 'dist\cli.js'
$extensionEntry = Join-Path $extensionDir 'dist\index.js'
$pluginDir = Join-Path $env:APPDATA 'Vortex\plugins\vortex-mcp'

foreach ($required in @(
    (Join-Path $RepoRoot 'package.json'),
    (Join-Path $facadeDir 'package.json'),
    (Join-Path $extensionDir 'package.json'),
    (Join-Path $extensionDir 'scripts\install-local.mjs')
)) {
    if (-not (Test-Path -LiteralPath $required)) {
        throw "Expected file not found: $required . Is -RepoRoot pointing at the nexus-vortex-mcp repository root?"
    }
}
if ([string]::IsNullOrWhiteSpace($env:APPDATA)) {
    throw 'APPDATA environment variable is empty; cannot locate the Vortex plugins folder.'
}

Write-Host "nexus-vortex-mcp setup"
Write-Host "Repo root : $RepoRoot"
Write-Host "Plugin dir: $pluginDir"

# ---------------------------------------------------------------------------
# 1. Node.js and npm checks
# ---------------------------------------------------------------------------
Write-Step 'Checking Node.js and npm'

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if ($null -eq $nodeCmd) {
    throw 'node was not found on PATH. Install Node.js >= 22 (https://nodejs.org) and re-run this script.'
}
$nodeVersion = (& node --version).Trim()
$nodeMajor = 0
if ($nodeVersion -match '^v(\d+)\.') {
    $nodeMajor = [int]$Matches[1]
}
if ($nodeMajor -lt 22) {
    throw ("Node {0} found, but the facade (root package.json and packages/facade/package.json, engines.node >=22) " +
           'requires Node.js >= 22. The Vortex extension alone requires >= 20. Upgrade Node.js and re-run.') -f $nodeVersion
}
Write-Host "    node $nodeVersion (required >= 22)"

$npmCmd = Get-Command npm.cmd -ErrorAction SilentlyContinue
if ($null -eq $npmCmd) { $npmCmd = Get-Command npm -ErrorAction SilentlyContinue }
if ($null -eq $npmCmd) {
    throw 'npm was not found on PATH. It normally ships with Node.js; reinstall Node.js >= 22 and re-run.'
}
$npmPath = $npmCmd.Source
Write-Host "    npm found: $npmPath"

# ---------------------------------------------------------------------------
# 2. pnpm (Corepack fallback)
# ---------------------------------------------------------------------------
Write-Step 'Checking pnpm'

function Resolve-PnpmPath {
    $cmd = Get-Command pnpm.cmd -ErrorAction SilentlyContinue
    if ($null -eq $cmd) { $cmd = Get-Command pnpm -ErrorAction SilentlyContinue }
    if ($null -eq $cmd) { return $null }
    return $cmd.Source
}

$pnpmPath = Resolve-PnpmPath
if ($null -eq $pnpmPath) {
    Write-Host '    pnpm not found; trying Corepack (ships with Node.js)...'
    $corepackCmd = Get-Command corepack -ErrorAction SilentlyContinue
    if ($null -eq $corepackCmd) {
        throw 'pnpm and corepack were both not found. Install pnpm with "npm install -g pnpm@9.15.0" (or enable Corepack) and re-run.'
    }
    & corepack enable
    if ($LASTEXITCODE -ne 0) { throw "corepack enable failed with exit code $LASTEXITCODE." }
    & corepack prepare pnpm@9.15.0 --activate
    if ($LASTEXITCODE -ne 0) { throw "corepack prepare pnpm@9.15.0 --activate failed with exit code $LASTEXITCODE." }
    $pnpmPath = Resolve-PnpmPath
    if ($null -eq $pnpmPath) {
        throw 'Corepack ran but pnpm is still not resolvable in this shell. Open a NEW PowerShell window and re-run this script.'
    }
}
$pnpmVersion = (& $pnpmPath --version | Select-Object -First 1).Trim()
Write-Host "    pnpm $pnpmVersion ($pnpmPath)"

# ---------------------------------------------------------------------------
# 3. Build the facade (MIT, npm workspace at the repository root)
# ---------------------------------------------------------------------------
Write-Step 'Building the facade (packages/facade)'
Write-Host '    Root scripts from package.json: "npm install --ignore-scripts", then "npm run build"'
Write-Host '    (root build delegates to the facade workspace: tsc -p tsconfig.build.json).'

Invoke-Checked -FilePath $npmPath -ArgumentList @('install', '--ignore-scripts') `
    -WorkingDirectory $RepoRoot -StepName 'facade npm install'
Invoke-Checked -FilePath $npmPath -ArgumentList @('run', 'build') `
    -WorkingDirectory $RepoRoot -StepName 'facade build'

if (-not (Test-Path -LiteralPath $facadeCli)) {
    throw "Facade build reported success but $facadeCli is missing."
}
Write-Host "    OK: $facadeCli"

# ---------------------------------------------------------------------------
# 4. Build the Vortex extension (GPL-3.0-only, own pnpm/tsup toolchain)
# ---------------------------------------------------------------------------
Write-Step 'Building the Vortex extension (packages/vortex-extension)'

Invoke-Checked -FilePath $pnpmPath -ArgumentList @('install', '--frozen-lockfile') `
    -WorkingDirectory $extensionDir -StepName 'extension pnpm install'
Invoke-Checked -FilePath $pnpmPath -ArgumentList @('run', 'build') `
    -WorkingDirectory $extensionDir -StepName 'extension build (tsup)'

if (-not (Test-Path -LiteralPath $extensionEntry)) {
    throw "Extension build reported success but $extensionEntry is missing."
}
Write-Host "    OK: $extensionEntry"

# ---------------------------------------------------------------------------
# 5. Install the extension into Vortex (extension's own install script)
# ---------------------------------------------------------------------------
Write-Step 'Installing the extension into Vortex'
Write-Host '    Using the extension own script: node scripts/install-local.mjs'
Write-Host '    (copies dist/ + info.json into %APPDATA%\Vortex\plugins\vortex-mcp; safe to re-run).'

Invoke-Checked -FilePath $nodeCmd.Source -ArgumentList @('scripts\install-local.mjs') `
    -WorkingDirectory $extensionDir -StepName 'extension install-local'

foreach ($installed in @((Join-Path $pluginDir 'index.js'), (Join-Path $pluginDir 'info.json'))) {
    if (-not (Test-Path -LiteralPath $installed)) {
        throw "Extension install reported success but $installed is missing."
    }
}
Write-Host "    OK: $pluginDir\index.js and info.json present"

# ---------------------------------------------------------------------------
# 6. VORTEX_MCP_TOKEN (generate only when unset; never overwrite)
# ---------------------------------------------------------------------------
Write-Step 'Checking VORTEX_MCP_TOKEN (User environment variable)'

$existingToken = [Environment]::GetEnvironmentVariable('VORTEX_MCP_TOKEN', 'User')
if ([string]::IsNullOrWhiteSpace($existingToken)) {
    $bytes = New-Object byte[] 32
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $rng.GetBytes($bytes)
    }
    finally {
        $rng.Dispose()
    }
    $token = ($bytes | ForEach-Object { $_.ToString('x2') }) -join ''
    if ($token -notmatch '^[0-9a-f]{64}$') {
        throw 'Generated token did not match the expected 64-hex format; refusing to persist it.'
    }
    [Environment]::SetEnvironmentVariable('VORTEX_MCP_TOKEN', $token, 'User')
    $env:VORTEX_MCP_TOKEN = $token
    $persisted = [Environment]::GetEnvironmentVariable('VORTEX_MCP_TOKEN', 'User')
    if ($persisted -ne $token) {
        throw 'Token was generated but could not be read back from the User environment; check permissions and re-run.'
    }
    Write-Host '    Generated a new 64-hex VORTEX_MCP_TOKEN and persisted it as a User environment variable.'
    Write-Host '    The value is intentionally not printed here. Read it back with:'
    Write-Host "        [Environment]::GetEnvironmentVariable('VORTEX_MCP_TOKEN', 'User')"
}
elseif ($existingToken -match '^[0-9a-fA-F]{64}$') {
    $env:VORTEX_MCP_TOKEN = $existingToken
    Write-Host '    VORTEX_MCP_TOKEN already set (64 hex) in the User environment; keeping it unchanged.'
}
else {
    Write-Host '    WARNING: VORTEX_MCP_TOKEN is set but is not a 64-hex-character string.'
    Write-Host '    Left unchanged on purpose. The extension only writes its iheanyi-style bridge.json'
    Write-Host '    (nexusmods-mcp/bridge.json) for 64-hex tokens, and write tools fail closed without'
    Write-Host '    a token both sides agree on. To regenerate, first clear the variable, then re-run:'
    Write-Host "        [Environment]::SetEnvironmentVariable('VORTEX_MCP_TOKEN', `$null, 'User')"
}

# ---------------------------------------------------------------------------
# 7. Exact next steps (printed only; nothing below is executed)
# ---------------------------------------------------------------------------
Write-Step 'Setup complete. Next steps (do these now)'

$descriptor = Join-Path $env:APPDATA 'Vortex\nexus-vortex-mcp\nexus-vortex-mcp.json'
$steps = @(
    '1. Quit Vortex COMPLETELY (exit the app, not just the window) and relaunch it.',
    '   The new plugin and the User-level VORTEX_MCP_TOKEN are only read at Vortex startup.',
    '   A Vortex instance that was already running during this setup will NOT see the token,',
    '   so its write tools stay disabled (fail closed) until the restart.',
    '',
    '2. Verify the extension is listening on loopback port 3701 (open a NEW PowerShell window):',
    '       Get-NetTCPConnection -LocalPort 3701 -State Listen',
    '       Get-Content "$env:APPDATA\Vortex\nexus-vortex-mcp\nexus-vortex-mcp.json"',
    ("   Expected descriptor: $descriptor  with port 3701 and tokenConfigured true."),
    '',
    '3. Wire your MCP client. opencode.example.json at the repo root is a ready example',
    '   for OpenCode (point its command path at this repo). Restart the MCP client afterwards',
    '   so it inherits the User environment. Set NEXUS_API_KEY yourself (this script never',
    '   touches it): it belongs in your client config only, never in committed files.',
    '',
    '4. Smoke-test both halves (full commands in INSTALL_FOR_AGENTS.md):',
    '   - curl.exe POST http://127.0.0.1:3701/mcp  (method initialize, Bearer token header)',
    '   - node stdio tools/list against packages\facade\dist\cli.js (expect 157 tools:',
    '     140 nexus_* + 8 vortex_* live + 9 vortex_offline_*).',
    '',
    'Re-running this script is safe: builds overwrite their own output, the plugin copy',
    'is overwritten, and an existing VORTEX_MCP_TOKEN is kept.'
)
foreach ($line in $steps) {
    Write-Host $line
}
