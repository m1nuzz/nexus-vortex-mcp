import http from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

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

import * as control from "./vortexControl";
import {
  AppError,
  createBridgeExecutor,
  handleBridgeRpcRequest,
  tokenMatches,
  type BridgeExecutor,
} from "./bridgeRpc";

// Mutable fake Vortex state, shaped like iheanyi's VortexState view of the
// real tree. Tests mutate it freely; nothing here touches a real profile.
function fakeState() {
  return {
    confidential: { account: { nexus: { APIKey: "fake-api-key-value-1234567890" } } },
    persistent: {
      nexus: { userInfo: { name: "bob", user_id: 42, is_premium: true, is_supporter: false } },
      profiles: {
        p1: {
          id: "p1",
          name: "Default",
          gameId: "skyrimse",
          modState: { m1: { enabled: true }, m2: { enabled: false } },
        },
        p2: { id: "p2", name: "Alt", gameId: "fallout4", modState: {} },
      },
      mods: {
        skyrimse: {
          m1: {
            state: "installed",
            attributes: { name: "Mod One", modId: 111, fileId: 222, version: "1.0" },
          },
          m2: {
            state: "installed",
            attributes: { name: "Mod Two", modId: 333, fileId: 444, version: "2.0" },
          },
        },
        fallout4: {},
      },
      downloads: {
        files: {
          d1: {
            state: "finished",
            game: ["skyrimse"],
            size: 10,
            received: 10,
            localPath: "C:\\secret\\archive.zip",
            modInfo: { nexus: { ids: { modId: 111, fileId: 222 } } },
          },
        },
      },
    },
    settings: {
      profiles: { activeProfileId: "p1", nextProfileId: "p1" },
      gameMode: { discovered: { skyrimse: { path: "C:/games/skyrim", name: "Skyrim" } } },
    },
    session: {
      gameMode: {
        known: [
          { id: "skyrimse", name: "Skyrim SE", details: { nexusPageId: "skyrimspecialedition" } },
        ],
      },
    },
  };
}

type FakeState = ReturnType<typeof fakeState>;

function fakeApi(state: FakeState, ext: Record<string, unknown> = {}) {
  return {
    getState: () => state,
    store: { getState: () => state },
    ext,
    events: {
      emit: vi.fn(),
      on: vi.fn(),
      eventNames: vi.fn(() => ["deploy-mods", "start-install-download", "remove-mod"]),
      listenerCount: vi.fn(() => 0),
    },
  } as never;
}

async function waitForJob(executor: BridgeExecutor, jobId: string) {
  for (let i = 0; i < 200; i++) {
    const job = (await executor("vortex_job", { jobId })) as { state: string };
    if (job.state === "succeeded" || job.state === "failed") {
      return job as { state: string; result?: never; error?: { code: string } };
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`job ${jobId} never settled`);
}

describe("bridgeRpc executor: reads", () => {
  let state: FakeState;

  beforeEach(() => {
    state = fakeState();
    vi.mocked(control.setModsEnabled).mockResolvedValue({
      profileId: "p1",
      enabled: true,
      changed: ["m2"],
      unchanged: [],
      failed: [],
    });
    vi.mocked(control.deployMods).mockResolvedValue({
      profileId: "p1",
      deployMs: 1,
      lootSort: "done",
    });
    vi.mocked(control.dispatchAction).mockResolvedValue(undefined);
  });

  it("vortex_status reports auth method without leaking the credential", async () => {
    const executor = createBridgeExecutor(fakeApi(state));
    const result = (await executor("vortex_status", {})) as Record<string, unknown>;
    expect(result["authenticated"]).toBe(true);
    expect(result["method"]).toBe("api-key");
    expect(result["activeProfileId"]).toBe("p1");
    expect(JSON.stringify(result)).not.toContain("fake-api-key-value");
  });

  it("nexus_account sanitizes userInfo to safe fields only", async () => {
    const executor = createBridgeExecutor(fakeApi(state));
    const result = (await executor("nexus_account", {})) as Record<string, unknown>;
    expect(result).toMatchObject({ authenticated: true, name: "bob", userId: 42, premium: true });
    expect(JSON.stringify(result)).not.toContain("fake-api-key-value");
  });

  it("vortex_profiles lists and filters by game", async () => {
    const executor = createBridgeExecutor(fakeApi(state));
    const all = (await executor("vortex_profiles", {})) as {
      items: Array<Record<string, unknown>>;
    };
    expect(all.items).toHaveLength(2);
    expect(all.items.find((p) => p["profileId"] === "p1")?.["active"]).toBe(true);
    const filtered = (await executor("vortex_profiles", { gameId: "fallout4" })) as {
      items: Array<Record<string, unknown>>;
    };
    expect(filtered.items.map((p) => p["profileId"])).toEqual(["p2"]);
  });

  it("vortex_mods joins enabled state for the profile and paginates", async () => {
    const executor = createBridgeExecutor(fakeApi(state));
    const page1 = (await executor("vortex_mods", { profileId: "p1", offset: 0, limit: 1 })) as {
      items: Array<Record<string, unknown>>;
      total: number;
      nextOffset: number | null;
    };
    expect(page1.total).toBe(2);
    expect(page1.nextOffset).toBe(1);
    expect(page1.items[0]).toMatchObject({
      modId: "m1",
      enabled: true,
      nexusModId: 111,
      version: "1.0",
    });
    const page2 = (await executor("vortex_mods", { profileId: "p1", offset: 1, limit: 1 })) as {
      items: Array<Record<string, unknown>>;
    };
    expect(page2.items[0]).toMatchObject({ modId: "m2", enabled: false });
  });

  it("vortex_mods throws profile_not_found (404) for an unknown profile", async () => {
    const executor = createBridgeExecutor(fakeApi(state));
    await expect(executor("vortex_mods", { profileId: "nope" })).rejects.toMatchObject({
      code: "profile_not_found",
      status: 404,
    });
  });

  it("vortex_downloads exposes localPath and md5 for the free disk copy", async () => {
    const executor = createBridgeExecutor(fakeApi(state));
    const result = (await executor("vortex_downloads", {})) as {
      items: Array<Record<string, unknown>>;
    };
    expect(result.items[0]).toMatchObject({
      downloadId: "d1",
      state: "finished",
      nexusModId: 111,
      path: "C:\\secret\\archive.zip",
      md5: null,
    });
  });

  it("vortex_games maps discovered games to Nexus domains", async () => {
    const executor = createBridgeExecutor(fakeApi(state));
    const result = (await executor("vortex_games", {})) as {
      items: Array<Record<string, unknown>>;
    };
    expect(result.items).toEqual([
      { gameId: "skyrimse", name: "Skyrim", nexusDomain: "skyrimspecialedition" },
    ]);
  });

  it("nexus_mod prefers api.ext.nexusGetModInfo when present", async () => {
    const nexusGetModInfo = vi.fn(async () => ({ name: "Mod One" }));
    const executor = createBridgeExecutor(fakeApi(state, { nexusGetModInfo }));
    const result = await executor("nexus_mod", { game: "skyrimspecialedition", modId: 111 });
    expect(result).toEqual({ data: { name: "Mod One" }, source: "vortex-client" });
    expect(nexusGetModInfo).toHaveBeenCalledWith("skyrimspecialedition", 111);
  });

  it("nexus_mod falls back to the HTTPS Nexus request with session auth", async () => {
    const paths: string[] = [];
    const nexusRequest = vi.fn(async (path: string, _auth?: unknown) => {
      paths.push(path);
      return { data: { name: "ViaApi" }, rateLimit: { "x-rl-hourly-remaining": "99" } };
    });
    const executor = createBridgeExecutor(fakeApi(state), { nexusRequest });
    const result = (await executor("nexus_mod", {
      game: "skyrimspecialedition",
      modId: 111,
    })) as Record<string, unknown>;
    expect(paths).toEqual(["/v1/games/skyrimspecialedition/mods/111.json"]);
    expect(result).toMatchObject({ data: { name: "ViaApi" } });
    const auth = vi.mocked(nexusRequest).mock.calls[0]?.[1];
    expect(auth).toEqual({ apiKey: "fake-api-key-value-1234567890" });
  });

  it("nexus operations reject with 401 when signed out", async () => {
    state.confidential = { account: {} } as FakeState["confidential"];
    const executor = createBridgeExecutor(fakeApi(state), {
      nexusRequest: vi.fn(async () => ({ data: {}, rateLimit: {} })),
    });
    await expect(
      executor("nexus_mod", { game: "skyrimspecialedition", modId: 111 }),
    ).rejects.toMatchObject({
      code: "not_authenticated",
      status: 401,
    });
  });

  it("nexus_games paginates and filters the upstream catalogue", async () => {
    const executor = createBridgeExecutor(fakeApi(state), {
      nexusRequest: vi.fn(async () => ({
        data: [
          { name: "Skyrim", domain_name: "skyrimspecialedition" },
          { name: "Fallout", domain_name: "fallout4" },
        ],
        rateLimit: {},
      })),
    });
    const result = (await executor("nexus_games", { query: "sky", offset: 0, limit: 50 })) as {
      items: Array<Record<string, unknown>>;
      total: number;
    };
    expect(result.total).toBe(1);
    expect(result.items[0]?.["domain_name"]).toBe("skyrimspecialedition");
  });

  it("rejects invalid input at the executor boundary", async () => {
    const executor = createBridgeExecutor(fakeApi(state));
    await expect(executor("vortex_mods", {})).rejects.toMatchObject({ code: "invalid_input" });
  });
});

describe("bridgeRpc executor: mutations via async jobs", () => {
  let state: FakeState;

  beforeEach(() => {
    state = fakeState();
    vi.mocked(control.setModsEnabled).mockResolvedValue({
      profileId: "p1",
      enabled: true,
      changed: ["m2"],
      unchanged: [],
      failed: [],
    });
    vi.mocked(control.deployMods).mockResolvedValue({
      profileId: "p1",
      deployMs: 7,
      lootSort: "done",
    });
    vi.mocked(control.dispatchAction).mockResolvedValue(undefined);
  });

  it("vortex_set_mod_enabled enqueues a job that verifies the state change", async () => {
    const executor = createBridgeExecutor(fakeApi(state));
    const queued = (await executor("vortex_set_mod_enabled", {
      profileId: "p1",
      modId: "m2",
      enabled: true,
    })) as { jobId: string; operation: string };
    expect(queued.operation).toBe("vortex_set_mod_enabled");
    const job = await waitForJob(executor, queued.jobId);
    expect(job.state).toBe("succeeded");
    expect(job.result).toEqual({ profileId: "p1", modId: "m2", enabled: true });
    expect(control.setModsEnabled).toHaveBeenCalledWith(expect.anything(), ["m2"], true, "p1");
  });

  it("vortex_set_mod_enabled fails the job when Vortex reports a failed mod", async () => {
    vi.mocked(control.setModsEnabled).mockResolvedValue({
      profileId: "p1",
      enabled: true,
      changed: [],
      unchanged: [],
      failed: ["m2"],
    });
    const executor = createBridgeExecutor(fakeApi(state));
    const queued = (await executor("vortex_set_mod_enabled", {
      profileId: "p1",
      modId: "m2",
      enabled: true,
    })) as { jobId: string };
    const job = await waitForJob(executor, queued.jobId);
    expect(job.state).toBe("failed");
    expect(job.error?.code).toBe("state_not_changed");
  });

  it("mutations require the target profile to be the active one (409)", async () => {
    const executor = createBridgeExecutor(fakeApi(state));
    await expect(
      executor("vortex_set_mod_enabled", { profileId: "p2", modId: "m1", enabled: true }),
    ).rejects.toMatchObject({ code: "profile_not_active", status: 409 });
  });

  it("vortex_deploy delegates to deployMods and reports its outcome", async () => {
    const executor = createBridgeExecutor(fakeApi(state));
    const queued = (await executor("vortex_deploy", { profileId: "p1" })) as { jobId: string };
    const job = await waitForJob(executor, queued.jobId);
    expect(job.state).toBe("succeeded");
    expect(job.result).toMatchObject({
      profileId: "p1",
      deployed: true,
      deployMs: 7,
      lootSort: "done",
    });
  });

  it("vortex_deploy surfaces a dialog-blocked deploy as a failed job", async () => {
    vi.mocked(control.deployMods).mockResolvedValue({
      blocked: "dialog",
      dialogs: [],
      profileId: "p1",
    } as never);
    const executor = createBridgeExecutor(fakeApi(state));
    const queued = (await executor("vortex_deploy", { profileId: "p1" })) as { jobId: string };
    const job = await waitForJob(executor, queued.jobId);
    expect(job.state).toBe("failed");
    expect(job.error?.code).toBe("deploy_blocked");
  });

  it("vortex_install_download awaits the start-install-download callback", async () => {
    vi.mocked(control.dispatchAction).mockResolvedValue("installed-mod-id");
    const executor = createBridgeExecutor(fakeApi(state));
    const queued = (await executor("vortex_install_download", {
      downloadId: "d1",
      profileId: "p1",
    })) as {
      jobId: string;
    };
    const job = await waitForJob(executor, queued.jobId);
    expect(job.state).toBe("succeeded");
    expect(job.result).toEqual({
      modId: "installed-mod-id",
      profileId: "p1",
      dialogClicked: null,
    });
    expect(control.dispatchAction).toHaveBeenCalledWith(
      expect.anything(),
      "start-install-download",
      ["d1", { allowAutoEnable: false, profileId: "p1" }, "__CALLBACK__"],
    );
  });

  it("vortex_remove_mod verifies the mod is gone afterwards", async () => {
    vi.mocked(control.dispatchAction).mockImplementation(async () => {
      delete (state.persistent.mods.skyrimse as Record<string, unknown>)["m1"];
      return undefined;
    });
    const executor = createBridgeExecutor(fakeApi(state));
    const queued = (await executor("vortex_remove_mod", { profileId: "p1", modId: "m1" })) as {
      jobId: string;
    };
    const job = await waitForJob(executor, queued.jobId);
    expect(job.state).toBe("succeeded");
    expect(job.result).toMatchObject({
      gameId: "skyrimse",
      modId: "m1",
      removed: true,
      affectsAllProfiles: true,
    });
  });

  it("vortex_download_mod requires a discovered game and queues the download", async () => {
    const nexusDownload = vi.fn(async () => "dl-1");
    const executor = createBridgeExecutor(fakeApi(state, { nexusDownload }));
    await expect(
      executor("vortex_download_mod", { gameId: "fallout4", modId: 1, fileId: 2 }),
    ).rejects.toMatchObject({ code: "game_not_discovered", status: 409 });
    const queued = (await executor("vortex_download_mod", {
      gameId: "skyrimse",
      modId: 111,
      fileId: 222,
    })) as { jobId: string };
    const job = await waitForJob(executor, queued.jobId);
    expect(job.state).toBe("succeeded");
    expect(job.result).toMatchObject({ downloadId: "dl-1" });
  });

  it("vortex_job throws job_not_found (404) for unknown ids", async () => {
    const executor = createBridgeExecutor(fakeApi(state));
    await expect(
      executor("vortex_job", { jobId: "00000000-0000-4000-8000-000000000000" }),
    ).rejects.toMatchObject({
      code: "job_not_found",
      status: 404,
    });
  });
});

describe("tokenMatches", () => {
  it("accepts only the exact bearer token", () => {
    expect(tokenMatches("Bearer abc", "abc")).toBe(true);
    expect(tokenMatches("Bearer abcd", "abc")).toBe(false);
    expect(tokenMatches(undefined, "abc")).toBe(false);
    expect(tokenMatches("bearer abc", "abc")).toBe(false);
  });
});

describe("handleBridgeRpcRequest (HTTP)", () => {
  const TOKEN = "a".repeat(64);
  let state: FakeState;
  let executor: BridgeExecutor;
  let server: http.Server;
  let port: number;

  function request(
    options: {
      method?: string;
      path?: string;
      headers?: Record<string, string>;
      body?: unknown;
      rawBody?: string;
    } = {},
  ): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          path: options.path ?? "/rpc",
          method: options.method ?? "POST",
          headers: options.headers ?? {},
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
      if (options.rawBody !== undefined) {
        req.write(options.rawBody);
      } else if (options.body !== undefined) {
        req.write(JSON.stringify(options.body));
      }
      req.end();
    });
  }

  const authed = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };

  beforeAll(async () => {
    state = fakeState();
    executor = createBridgeExecutor(fakeApi(state));
    server = http.createServer((req, res) => {
      void handleBridgeRpcRequest(req, res, executor, TOKEN);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(() => {
    server.close();
  });

  beforeEach(() => {
    vi.mocked(control.setModsEnabled).mockResolvedValue({
      profileId: "p1",
      enabled: false,
      changed: ["m1"],
      unchanged: [],
      failed: [],
    });
  });

  it("returns 401 without the bearer token and 200 with it", async () => {
    const noAuth = await request({ body: { operation: "vortex_status", input: {} } });
    expect(noAuth.status).toBe(401);
    expect(JSON.parse(noAuth.body)).toEqual({
      error: { code: "unauthorized", message: "Bridge token required." },
    });
    const wrong = await request({
      headers: { authorization: "Bearer wrong" },
      body: { operation: "vortex_status", input: {} },
    });
    expect(wrong.status).toBe(401);
    const ok = await request({
      headers: authed,
      body: { operation: "vortex_status", input: {} },
    });
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body).result).toMatchObject({
      activeProfileId: "p1",
      authenticated: true,
    });
  });

  it("rejects browser-style requests (Origin header) with 403", async () => {
    const res = await request({
      headers: { ...authed, origin: "http://evil.example" },
      body: { operation: "vortex_status", input: {} },
    });
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body).error.code).toBe("forbidden");
  });

  it("rejects non-loopback Host headers with 403", async () => {
    const res = await request({
      headers: { ...authed, host: "evil.example:1234" },
      body: { operation: "vortex_status", input: {} },
    });
    expect(res.status).toBe(403);
  });

  it("answers non-POST on /rpc with the iheanyi 404 body", async () => {
    const res = await request({ method: "GET", headers: authed });
    expect(res.status).toBe(404);
    expect(JSON.parse(res.body)).toEqual({
      error: { code: "not_found", message: "Use POST /rpc." },
    });
  });

  it("returns false (unclaimed) for paths other than /rpc", async () => {
    const claimed: boolean[] = [];
    const probe = http.createServer((req, res) => {
      void handleBridgeRpcRequest(req, res, executor, TOKEN).then((handled) => {
        claimed.push(handled);
        if (!handled) {
          res.writeHead(418).end("unclaimed");
        }
      });
    });
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const probePort = (probe.address() as AddressInfo).port;
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port: probePort, path: "/mcp", method: "POST" },
        (res) => resolve(res.statusCode ?? 0),
      );
      req.on("error", reject);
      req.end("{}");
    });
    probe.close();
    expect(status).toBe(418);
    expect(claimed).toEqual([false]);
  });

  it("rejects unknown operations and invalid input with 400 invalid_input", async () => {
    const unknown = await request({ headers: authed, body: { operation: "nope_op", input: {} } });
    expect(unknown.status).toBe(400);
    expect(JSON.parse(unknown.body).error.code).toBe("invalid_input");
    const badInput = await request({
      headers: authed,
      body: { operation: "vortex_mods", input: {} },
    });
    expect(badInput.status).toBe(400);
    expect(JSON.parse(badInput.body).error).toEqual({
      code: "invalid_input",
      message: "Invalid operation parameters.",
    });
  });

  it("rejects malformed JSON and bodies over 64 KiB", async () => {
    const garbage = await request({ headers: authed, rawBody: "not json" });
    expect(garbage.status).toBe(400);
    expect(JSON.parse(garbage.body).error.code).toBe("invalid_json");
    const huge = await request({ headers: authed, rawBody: "x".repeat(70 * 1024) });
    expect(huge.status).toBe(413);
    expect(JSON.parse(huge.body).error.code).toBe("body_too_large");
  });

  it("fails closed (401) when no token is configured on the server", async () => {
    const res = await new Promise<{ status: number }>((resolve, reject) => {
      const probe = http.createServer((req, r) => {
        void handleBridgeRpcRequest(req, r, executor, undefined);
      });
      probe.listen(0, "127.0.0.1", () => {
        const p = (probe.address() as AddressInfo).port;
        const req = http.request(
          { host: "127.0.0.1", port: p, path: "/rpc", method: "POST", headers: authed },
          (r) => {
            probe.close();
            resolve({ status: r.statusCode ?? 0 });
          },
        );
        req.on("error", reject);
        req.end(JSON.stringify({ operation: "vortex_status", input: {} }));
      });
    });
    expect(res.status).toBe(401);
  });

  it("runs a mutation as an async job pollable over the wire", async () => {
    const queued = await request({
      headers: authed,
      body: {
        operation: "vortex_set_mod_enabled",
        input: { profileId: "p1", modId: "m1", enabled: false },
      },
    });
    expect(queued.status).toBe(200);
    const jobId = JSON.parse(queued.body).result.jobId as string;
    expect(jobId).toMatch(/^[0-9a-f-]{36}$/);
    const polled = await request({
      headers: authed,
      body: { operation: "vortex_job", input: { jobId } },
    });
    expect(polled.status).toBe(200);
    const job = JSON.parse(polled.body).result as { state: string };
    expect(["queued", "running", "succeeded"]).toContain(job.state);
    const settled = await waitForJob(executor, jobId);
    expect(settled.state).toBe("succeeded");
  });

  it("wraps executor AppErrors with their HTTP status", async () => {
    const res = await request({
      headers: authed,
      body: { operation: "vortex_mods", input: { profileId: "missing" } },
    });
    expect(res.status).toBe(404);
    expect(JSON.parse(res.body).error.code).toBe("profile_not_found");
  });
});

describe("bridgeRpc executor: DOM dialogs and quiet window", () => {
  let state: FakeState;
  const g = globalThis as { document?: unknown; require?: unknown; window?: unknown };

  beforeEach(() => {
    state = fakeState();
    vi.mocked(control.dispatchAction).mockReset();
    vi.mocked(control.dispatchAction).mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await createBridgeExecutor(fakeApi(fakeState()))("vortex_window_quiet", {
      release: true,
    }).catch(() => undefined);
    delete g.document;
    delete g.require;
    delete g.window;
  });

  it("vortex_dom_click rejects an invalid regex with 400", async () => {
    const executor = createBridgeExecutor(fakeApi(state));
    await expect(executor("vortex_dom_click", { text: "(" })).rejects.toMatchObject({
      code: "invalid_pattern",
      status: 400,
    });
  });

  it("vortex_dom_click clicks a matching button", async () => {
    const clicks: string[] = [];
    g.document = {
      querySelectorAll: () => [
        { textContent: "Install options Continue", click: () => clicks.push("continue") },
      ],
    };
    const executor = createBridgeExecutor(fakeApi(state));
    const r = await executor("vortex_dom_click", { text: "continue", timeoutMs: 500 });
    expect(r).toMatchObject({ clicked: true, text: "Install options Continue" });
    expect(clicks).toEqual(["continue"]);
  });

  it("vortex_dom_click times out safely without a renderer document", async () => {
    const executor = createBridgeExecutor(fakeApi(state));
    await expect(
      executor("vortex_dom_click", { text: "continue", timeoutMs: 500 }),
    ).rejects.toMatchObject({ code: "dialog_timeout", status: 408 });
  });

  it("vortex_download_nxm opens nxm:// and clicks Download manually", async () => {
    const openExternal = vi.fn(async () => undefined);
    const clicks: string[] = [];
    g.require = (m: string) =>
      m === "electron" ? { shell: { openExternal } } : null;
    g.document = {
      querySelectorAll: () => [
        { textContent: "Download manually", click: () => clicks.push("manual") },
      ],
    };
    const executor = createBridgeExecutor(fakeApi(state));
    const r = await executor("vortex_download_nxm", {
      game: "skyrimspecialedition",
      modId: 1,
      fileId: 2,
    });
    expect(openExternal).toHaveBeenCalledWith("nxm://skyrimspecialedition/mods/1/files/2");
    expect(r).toMatchObject({ started: true });
    expect(clicks).toEqual(["manual"]);
  });

  it("vortex_download_nxm returns dialog_timeout without a renderer document", async () => {
    g.require = () => ({ shell: { openExternal: async () => undefined } });
    const executor = createBridgeExecutor(fakeApi(state));
    await expect(
      executor("vortex_download_nxm", {
        game: "skyrimspecialedition",
        modId: 1,
        fileId: 2,
      }),
    ).rejects.toMatchObject({ code: "dialog_timeout", status: 408 });
  });

  it("vortex_install_download presses Continue while the install callback is pending", async () => {
    let release: (value: string) => void = () => undefined;
    const pending = new Promise<string>((resolve) => {
      release = resolve;
    });
    vi.mocked(control.dispatchAction).mockReturnValue(pending as never);
    const clicks: string[] = [];
    g.document = {
      querySelectorAll: () => [
        {
          textContent: "Continue",
          click: () => {
            clicks.push("continue");
            release("installed-mod-id");
          },
        },
      ],
    };
    const executor = createBridgeExecutor(fakeApi(state));
    const queued = (await executor("vortex_install_download", {
      downloadId: "d1",
      profileId: "p1",
    })) as { jobId: string };
    const job = await waitForJob(executor, queued.jobId);
    expect(job.state).toBe("succeeded");
    expect(job.result).toMatchObject({ dialogClicked: "Continue" });
    expect(clicks).toEqual(["continue"]);
  });

  it("vortex_install_download fails fast when the install rejects without a dialog", async () => {
    vi.mocked(control.dispatchAction).mockRejectedValue(new Error("install failed"));
    const executor = createBridgeExecutor(fakeApi(state));
    const queued = (await executor("vortex_install_download", {
      downloadId: "d1",
      profileId: "p1",
    })) as { jobId: string };
    const started = Date.now();
    const job = await waitForJob(executor, queued.jobId);
    expect(job.state).toBe("failed");
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("vortex_window_quiet reports false without a renderer window API", async () => {
    const executor = createBridgeExecutor(fakeApi(state));
    const r = await executor("vortex_window_quiet", {});
    expect(r).toMatchObject({ quieted: false, patched: [] });
  });

  it("vortex_window_quiet suppresses raise calls and restores them", async () => {
    const calls: string[] = [];
    const originalShow = vi.fn(async () => {
      calls.push("show");
    });
    const originalTop = vi.fn(async (_id: number, flag: boolean) => {
      calls.push(`top:${flag}`);
    });
    const api = {
      show: originalShow,
      focus: vi.fn(async () => undefined),
      restore: vi.fn(async () => undefined),
      moveTop: vi.fn(async () => undefined),
      setAlwaysOnTop: originalTop,
    };
    g.window = { api: { window: api } };
    const executor = createBridgeExecutor(fakeApi(state));
    const r = await executor("vortex_window_quiet", { holdMs: 5_000 });
    expect(r).toMatchObject({
      quieted: true,
      patched: ["show", "focus", "restore", "moveTop", "setAlwaysOnTop"],
    });
    await api.show();
    await api.setAlwaysOnTop(1, true);
    await api.setAlwaysOnTop(1, false);
    expect(originalShow).not.toHaveBeenCalled();
    expect(originalTop).toHaveBeenCalledTimes(1);
    expect(originalTop).toHaveBeenCalledWith(1, false);
    const released = await executor("vortex_window_quiet", { release: true });
    expect(released).toMatchObject({ quieted: false, released: true });
    await api.show();
    expect(originalShow).toHaveBeenCalledTimes(1);
  });

  it("vortex_download_nxm treats an existing native download as started", async () => {
    const openExternal = vi.fn(async () => undefined);
    g.require = (m: string) =>
      m === "electron" ? { shell: { openExternal } } : null;
    const executor = createBridgeExecutor(fakeApi(state));
    const r = await executor("vortex_download_nxm", {
      game: "skyrimspecialedition",
      modId: 111,
      fileId: 222,
    });
    expect(r).toMatchObject({ started: true, mode: "native" });
  });

  it("vortex_download_nxm prefers window.api.shell.openUrl", async () => {
    const openUrl = vi.fn(async () => undefined);
    g.window = { api: { shell: { openUrl } } };
    g.document = {
      querySelectorAll: () => [
        { textContent: "Download manually", click: () => undefined },
      ],
    };
    const executor = createBridgeExecutor(fakeApi(state));
    const r = await executor("vortex_download_nxm", {
      game: "skyrimspecialedition",
      modId: 1,
      fileId: 2,
    });
    expect(openUrl).toHaveBeenCalledWith("nxm://skyrimspecialedition/mods/1/files/2");
    expect(r).toMatchObject({ started: true, mode: "dialog" });
  });
});

describe("AppError", () => {
  it("carries code/status/details", () => {
    const err = new AppError("x_code", "msg", 418, { a: 1 });
    expect(err.code).toBe("x_code");
    expect(err.status).toBe(418);
    expect(err.details).toEqual({ a: 1 });
  });
});
