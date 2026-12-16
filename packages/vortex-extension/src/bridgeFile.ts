import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// Bridge-file discovery for local MCP clients (nexus-vortex-mcp facade and
// iheanyi/nexusmods-mcp-style clients). This only *advertises* the already
// running loopback MCP endpoint; it does not start any extra server and it
// never generates or invents a token.
//
// Files written (best effort, failures are the caller's to log):
//   <Vortex userData>/nexus-vortex-mcp/nexus-vortex-mcp.json
//     { version: 1, port, url, tokenConfigured }        (always)
//   <Vortex userData>/nexusmods-mcp/bridge.json
//     { version: 1, port, token }                       (only when the
//     configured VORTEX_MCP_TOKEN is a 64-char hex string, matching the
//     iheanyi bridge descriptor format those clients parse)
//
// The directory is overridable with VORTEX_BRIDGE_FILE (full file path for
// the iheanyi-style bridge.json); portable/Wine/sandboxed Vortex installs
// can point it at the right place.

function vortexUserDataDir(): string {
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    return path.join(appData, "Vortex");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "Vortex");
  }
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(configHome, "Vortex");
}

function writeJsonAtomically(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function writeBridgeFiles(port: number, token: string | undefined): void {
  const url = `http://127.0.0.1:${port}/mcp`;
  const userData = vortexUserDataDir();

  writeJsonAtomically(path.join(userData, "nexus-vortex-mcp", "nexus-vortex-mcp.json"), {
    version: 1,
    port,
    url,
    tokenConfigured: token !== undefined,
  });

  const bridgeOverride = process.env.VORTEX_BRIDGE_FILE?.trim();
  if (token !== undefined && /^[a-f0-9]{64}$/.test(token)) {
    const bridgeFile = bridgeOverride
      ? bridgeOverride
      : path.join(userData, "nexusmods-mcp", "bridge.json");
    writeJsonAtomically(bridgeFile, { version: 1, port, token });
  }
}
