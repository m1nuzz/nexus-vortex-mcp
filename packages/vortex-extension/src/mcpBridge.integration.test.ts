import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@nexusmods/vortex-api", () => ({
  log: vi.fn(),
}));

vi.mock("./vortexControl", () => ({
  setModsEnabled: vi.fn(async () => ({
    profileId: "p1",
    enabled: true,
    changed: [],
    unchanged: [],
    failed: [],
  })),
  deployMods: vi.fn(async () => ({ profileId: "p1", deployMs: 1, lootSort: "done" })),
  dispatchAction: vi.fn(async () => undefined),
}));

// End-to-end wiring through startMcpServer: /rpc must be reachable on the
// same server/port/token as /mcp, and the offline tools must be listed.
const TOKEN = "b".repeat(64);
let port: number;
let server: http.Server;
let savedAppData: string | undefined;
let tempAppData: string;

const fakeState = {
  confidential: { account: { nexus: {} } },
  persistent: { profiles: {}, mods: {}, downloads: { files: {} } },
  settings: {
    profiles: { activeProfileId: "p1", nextProfileId: "p1" },
    gameMode: { discovered: {} },
  },
  session: { gameMode: { known: [] } },
};

function request(
  pathName: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: pathName,
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.on("error", reject);
    req.write(JSON.stringify(body));
    req.end();
  });
}

function toolNames(body: string): string[] {
  const dataLine = body.split("\n").find((line) => line.startsWith("data: "));
  const parsed = JSON.parse(dataLine?.slice("data: ".length) ?? "{}") as {
    result?: { tools?: Array<{ name: string }> };
  };
  return (parsed.result?.tools ?? []).map((tool) => tool.name);
}

describe("mcpServer + bridgeRpc + offline wiring", () => {
  beforeAll(async () => {
    tempAppData = await mkdtemp(path.join(os.tmpdir(), "vortex-bridge-test-"));
    savedAppData = process.env.APPDATA;
    process.env.APPDATA = tempAppData;
    process.env.VORTEX_MCP_PORT = "38175";
    process.env.VORTEX_MCP_TOKEN = TOKEN;
    process.env.VORTEX_STATE_DIR = path.join(tempAppData, "no-such-state.v2");
    port = 38175;
    const { startMcpServer } = await import("./mcpServer");
    server = startMcpServer({
      getState: () => fakeState,
      store: { getState: () => fakeState },
      ext: {},
      events: { emit: vi.fn(), eventNames: () => [], listenerCount: () => 0 },
    } as never);
    await new Promise<void>((resolve) => server.once("listening", resolve));
  });

  afterAll(async () => {
    server.close();
    delete process.env.VORTEX_MCP_PORT;
    delete process.env.VORTEX_MCP_TOKEN;
    delete process.env.VORTEX_STATE_DIR;
    if (savedAppData === undefined) {
      delete process.env.APPDATA;
    } else {
      process.env.APPDATA = savedAppData;
    }
    await rm(tempAppData, { recursive: true, force: true }).catch(() => undefined);
  });

  it("serves POST /rpc on the same port with the shared token", async () => {
    const unauth = await request("/rpc", { operation: "vortex_status", input: {} });
    expect(unauth.status).toBe(401);
    const ok = await request(
      "/rpc",
      { operation: "vortex_status", input: {} },
      { authorization: `Bearer ${TOKEN}` },
    );
    expect(ok.status).toBe(200);
    const parsed = JSON.parse(ok.body) as { result: Record<string, unknown> };
    expect(parsed.result["activeProfileId"]).toBe("p1");
    expect(parsed.result["authenticated"]).toBe(false);
  });

  it("still serves /mcp and 404s unknown paths", async () => {
    const init = await request(
      "/mcp",
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2026-07-28",
          capabilities: {},
          clientInfo: { name: "t", version: "0" },
        },
      },
      { authorization: `Bearer ${TOKEN}` },
    );
    expect(init.status).toBe(200);
    const unknown = await request("/nope", {}, { authorization: `Bearer ${TOKEN}` });
    expect(unknown.status).toBe(404);
  });

  it("lists all nine vortex_offline_* tools as read tools", async () => {
    const res = await request(
      "/mcp",
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { authorization: `Bearer ${TOKEN}` },
    );
    expect(res.status).toBe(200);
    const names = toolNames(res.body);
    for (const name of [
      "vortex_offline_games",
      "vortex_offline_profiles",
      "vortex_offline_mods",
      "vortex_offline_load_order",
      "vortex_offline_conflicts",
      "vortex_offline_duplicates",
      "vortex_offline_stale",
      "vortex_offline_history",
      "vortex_offline_info",
    ]) {
      expect(names).toContain(name);
    }
  });

  it("vortex_offline_games falls back to live Vortex API state when the snapshot is missing", async () => {
    // VORTEX_STATE_DIR points at a nonexistent dir, so the LevelDB snapshot
    // fails state_unavailable; the fake live state (empty persistent hive)
    // must serve the op instead, honestly labeled via the `source` field.
    // (Both-sources-failed -> offline_unavailable is covered by unit tests
    // in offlineState.test.ts.)
    const res = await request(
      "/mcp",
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "vortex_offline_games", arguments: {} },
      },
      { authorization: `Bearer ${TOKEN}` },
    );
    expect(res.status).toBe(200);
    expect(res.body).toContain("state.v2 snapshot (locked) via live Vortex API");
    expect(res.body).toContain('\\"games\\": []');
  });
});
