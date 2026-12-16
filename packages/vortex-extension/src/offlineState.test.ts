import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { AppError } from "./bridgeRpc";
import {
  LIVE_FALLBACK_SOURCE,
  OFFLINE_SNAPSHOT_SOURCE,
  OfflineSnapshot,
  classicLevelFromModule,
  defaultStateDir,
  executeOfflineFromDisk,
  executeOfflineOp,
  isSnapshotUnavailableError,
  liveStateFromApi,
  loadLiveSnapshot,
  parseSnapshotEntries,
  snapshotCopy,
  snapshotFromLiveState,
  type OfflineOp,
} from "./offlineState";

// Synthetic state.v2 fixture: raw LevelDB string values exactly as Vortex's
// flattened-redux store writes them (`###` nested paths, JSON-encoded
// leaves). No real user profile is read by these tests.
const J = (v: unknown): string => JSON.stringify(v);

function FakeClassicLevel(): void {
  // stand-in constructor for classicLevelFromModule shape tests
}

const FIXTURE: Record<string, string> = {
  // mods: skyrimse m1 (Mod One, nexus 111, cat 1, stale candidate),
  // m2 (same Nexus id 111 -> duplicate), m3 (dependency variant, primary=false)
  "persistent###mods###skyrimse###m1###state": J("installed"),
  "persistent###mods###skyrimse###m1###attributes###modName": J("Mod One"),
  "persistent###mods###skyrimse###m1###attributes###modId": J(111),
  "persistent###mods###skyrimse###m1###attributes###modVersion": J("1.0"),
  "persistent###mods###skyrimse###m1###attributes###category": J(1),
  "persistent###mods###skyrimse###m1###attributes###author": J("Alice"),
  "persistent###mods###skyrimse###m1###attributes###newestVersion": J("2.0"),
  "persistent###mods###skyrimse###m2###state": J("installed"),
  "persistent###mods###skyrimse###m2###attributes###modName": J("Mod One (old)"),
  "persistent###mods###skyrimse###m2###attributes###modId": J(111),
  "persistent###mods###skyrimse###m2###attributes###modVersion": J("0.9"),
  "persistent###mods###skyrimse###m3###state": J("installed"),
  "persistent###mods###skyrimse###m3###attributes###modName": J("Helper Lib"),
  "persistent###mods###skyrimse###m3###attributes###modId": J(333),
  "persistent###mods###skyrimse###m3###attributes###isPrimary": J(false),
  "persistent###mods###skyrimse###m3###attributes###variant": J("v2"),
  // fallout4: one mod, no active profile recorded
  "persistent###mods###fallout4###f1###state": J("installed"),
  "persistent###mods###fallout4###f1###attributes###modName": J("FO Mod"),
  // profiles: p1 active for skyrimse (m1+m3 enabled), p2 inactive alt
  "persistent###profiles###p1###id": J("p1"),
  "persistent###profiles###p1###name": J("Default"),
  "persistent###profiles###p1###gameId": J("skyrimse"),
  "persistent###profiles###p1###lastActivated": J(100),
  "persistent###profiles###p1###modState###m1###enabled": J(true),
  "persistent###profiles###p1###modState###m1###enabledTime": J(5),
  "persistent###profiles###p1###modState###m3###enabled": J(true),
  "persistent###profiles###p2###id": J("p2"),
  "persistent###profiles###p2###name": J("Alt"),
  "persistent###profiles###p2###gameId": J("skyrimse"),
  "persistent###profiles###p2###lastActivated": J(50),
  "settings###profiles###lastActiveProfile###skyrimse": J("p1"),
  // categories
  "persistent###categories###skyrimse###1###name": J("Gameplay"),
  // load orders: p1 file-based (Vortex deployer) + plugin order as fallback
  "persistent###loadOrders###p1###Vortex": J([
    { id: "a", name: "Helper Lib.esp", enabled: true },
    { id: "b", name: "ModOne.esp", enabled: true },
  ]),
  "persistent###loadOrder###p2": J([{ id: "c", name: "Skyrim.esm", enabled: true }]),
  // game info
  "settings###gameMode###discovered###skyrimse###path": J("C:/games/skyrim"),
  "settings###gameMode###discovered###skyrimse###store": J("steam"),
  "settings###mods###installPath###skyrimse": J("C:/staging/skyrimse"),
  "persistent###gameMode###versions###skyrimse": J("1.6.1170"),
  "persistent###deployment###deploymentCounter###skyrimse": J(7),
  "persistent###deployment###needToDeploy###skyrimse": J(false),
  // account summary (persistent only; no confidential hive in offline DB view)
  "persistent###nexus###userInfo###name": J("bob"),
  "persistent###nexus###userInfo###userId": J(42),
  "persistent###nexus###userInfo###isPremium": J(true),
  "persistent###nexus###userInfo###isSupporter": J(false),
  // history
  "persistent###history###historyStacks###mods": J([{ a: 1 }, { a: 2 }]),
};

function snapshot(): OfflineSnapshot {
  return new OfflineSnapshot(parseSnapshotEntries(FIXTURE));
}

function run(op: OfflineOp, input: unknown = {}): Record<string, unknown> {
  return executeOfflineOp(snapshot(), op, input) as Record<string, unknown>;
}

// Live Redux-state fixture: the same logical data as FIXTURE above, in the
// shape vortexControl's live tools read (persistent.mods[game][mod] with
// attributes.version / string category / string nexus id, profiles with
// modState, settings.profiles.lastActiveProfile, the top-level plugin
// loadOrder record). Deliberate divergences from the DB fixture exercise
// the live normalizations: category "1" (string), modId "111" (string),
// version (not modVersion), isPrimary 0 (number), a pendingRemove profile,
// and confidential/userInfo secrets that must never be projected.
const LIVE_STATE = {
  persistent: {
    mods: {
      skyrimse: {
        m1: {
          id: "m1",
          state: "installed",
          type: "",
          attributes: {
            modName: "Mod One",
            modId: 111,
            version: "1.0",
            category: "1",
            author: "Alice",
            source: "nexus",
            newestVersion: "2.0",
            fileName: "modone.zip",
            fileSize: 123,
          },
        },
        m2: {
          id: "m2",
          state: "installed",
          type: "",
          attributes: { modName: "Mod One (old)", modId: "111", modVersion: "0.9" },
        },
        m3: {
          id: "m3",
          state: "installed",
          type: "",
          attributes: {
            modName: "Helper Lib",
            modId: 333,
            isPrimary: 0,
            variant: "v2",
            installedAsDependency: true,
          },
        },
      },
      fallout4: {
        f1: {
          id: "f1",
          state: "installed",
          type: "",
          attributes: { modName: "FO Mod" },
        },
      },
    },
    profiles: {
      p1: {
        id: "p1",
        name: "Default",
        gameId: "skyrimse",
        lastActivated: 100,
        modState: { m1: { enabled: true, enabledTime: 5 }, m3: { enabled: true, enabledTime: 6 } },
      },
      p2: { id: "p2", name: "Alt", gameId: "skyrimse", lastActivated: 50, modState: {} },
      p3ghost: {
        id: "p3ghost",
        name: "Ghost",
        gameId: "skyrimse",
        lastActivated: 10,
        pendingRemove: true,
        modState: {},
      },
    },
    categories: { skyrimse: { "1": { name: "Gameplay", order: 0, parentCategory: "0" } } },
    loadOrders: {
      p1: {
        Vortex: [
          { id: "a", name: "Helper Lib.esp", enabled: true },
          { id: "b", name: "ModOne.esp", enabled: true },
        ],
      },
    },
    loadOrder: { p2: [{ id: "c", name: "Skyrim.esm", enabled: true }] },
    deployment: { deploymentCounter: { skyrimse: 7 }, needToDeploy: { skyrimse: false } },
    gameMode: { versions: { skyrimse: "1.6.1170" } },
    history: { historyStacks: { mods: [{ a: 1 }, { a: 2 }] } },
    nexus: {
      userInfo: {
        name: "bob",
        userId: 42,
        isPremium: true,
        isSupporter: false,
        email: "secret@example.com",
      },
    },
  },
  settings: {
    profiles: {
      activeProfileId: "p1",
      nextProfileId: "p1",
      lastActiveProfile: { skyrimse: "p1" },
    },
    gameMode: { discovered: { skyrimse: { path: "C:/games/skyrim", store: "steam" } } },
    mods: { installPath: { skyrimse: "C:/staging/skyrimse" } },
  },
  loadOrder: {
    "ModOne.esp": { loadOrder: 1, enabled: true },
    "Helper Lib.esp": { loadOrder: 0, enabled: true },
  },
  session: { plugins: { pluginList: { "ModOne.esp": { modId: "m1", isNative: false } } } },
  confidential: { account: { nexus: { APIKey: "confidential-key-that-must-not-leak" } } },
};

function liveSnapshot(state: unknown = LIVE_STATE): OfflineSnapshot {
  return snapshotFromLiveState(state);
}

function runLive(op: OfflineOp, input: unknown = {}): Record<string, unknown> {
  return executeOfflineOp(liveSnapshot(), op, input, LIVE_FALLBACK_SOURCE) as Record<
    string,
    unknown
  >;
}

/** Simulates the live-locked MANIFEST failure: snapshotCopy after retries. */
async function lockedSnapshot(): Promise<OfflineSnapshot> {
  throw new AppError("state_unavailable", "Could not snapshot Vortex state at X/state.v2.", 503, {
    causeCode: "EBUSY",
  });
}

describe("offlineState parser (synthetic fixture)", () => {
  it("parseSnapshotEntries JSON-decodes leaves and keeps raw strings raw", () => {
    const entries = parseSnapshotEntries({ a: J({ x: 1 }), b: "plain", c: J(3) });
    expect(entries.get("a")).toEqual({ x: 1 });
    expect(entries.get("b")).toBe("plain");
    expect(entries.get("c")).toBe(3);
  });

  it("vortex_offline_games lists games with counts and active profiles", () => {
    const result = run("vortex_offline_games");
    expect(result["source"]).toBe("state.v2 snapshot");
    const games = result["games"] as Array<Record<string, unknown>>;
    expect(games[0]).toMatchObject({ gameId: "skyrimse", modCount: 3, activeProfileId: "p1" });
    expect(games[1]).toMatchObject({ gameId: "fallout4", modCount: 1 });
    expect(games[1]?.["activeProfileId"]).toBeUndefined();
  });

  it("vortex_offline_profiles marks the active profile and hides modState", () => {
    const result = run("vortex_offline_profiles", { gameId: "skyrimse" });
    const profiles = result["profiles"] as Array<Record<string, unknown>>;
    expect(profiles).toHaveLength(2);
    expect(profiles.find((p) => p["profileId"] === "p1")).toMatchObject({
      name: "Default",
      active: true,
    });
    expect(profiles.find((p) => p["profileId"] === "p2")).toMatchObject({ active: false });
    expect(JSON.stringify(result)).not.toContain("modState");
  });

  it("vortex_offline_mods joins profile enabled-state and category names", () => {
    const result = run("vortex_offline_mods", { gameId: "skyrimse" });
    expect(result["profileId"]).toBe("p1");
    expect(result["total"]).toBe(3);
    expect(result["enabledCount"]).toBe(2);
    const items = result["items"] as Array<Record<string, unknown>>;
    expect(items.find((m) => m["modId"] === "m1")).toMatchObject({
      name: "Mod One",
      nexusModId: 111,
      version: "1.0",
      category: "Gameplay",
      author: "Alice",
      enabled: true,
    });
    expect(items.find((m) => m["modId"] === "m2")?.["enabled"]).toBe(false);
    expect(items.find((m) => m["modId"] === "m3")?.["enabled"]).toBe(true);
  });

  it("vortex_offline_mods honors an explicit profile and pagination", () => {
    const alt = run("vortex_offline_mods", { gameId: "skyrimse", profileId: "p2" });
    expect(alt["enabledCount"]).toBe(0);
    const page = run("vortex_offline_mods", { gameId: "skyrimse", offset: 2, limit: 1 });
    expect(page["items"]).toHaveLength(1);
    expect(page["nextOffset"]).toBeNull();
    const first = run("vortex_offline_mods", { gameId: "skyrimse", offset: 0, limit: 2 });
    expect(first["nextOffset"]).toBe(2);
  });

  it("requires gameId for game-scoped operations", () => {
    expect(() => run("vortex_offline_mods", {})).toThrowError(
      expect.objectContaining({ code: "missing_game", status: 400 }),
    );
  });

  it("vortex_offline_load_order returns the file-based order by default", () => {
    const result = run("vortex_offline_load_order", { gameId: "skyrimse" });
    expect(result["kind"]).toBe("file-based");
    expect(result["profileId"]).toBe("p1");
    const entries = result["entries"] as Array<Record<string, unknown>>;
    expect(entries.map((e) => e["name"])).toEqual(["Helper Lib.esp", "ModOne.esp"]);
  });

  it("vortex_offline_load_order falls back to plugin order per profile", () => {
    const result = run("vortex_offline_load_order", { gameId: "skyrimse", profileId: "p2" });
    expect(result["kind"]).toBe("plugin");
    expect(result["total"]).toBe(1);
  });

  it("vortex_offline_load_order errors when no active profile is recorded", () => {
    expect(() => run("vortex_offline_load_order", { gameId: "fallout4" })).toThrowError(
      expect.objectContaining({ code: "no_active_profile", status: 404 }),
    );
  });

  it("vortex_offline_duplicates groups by Nexus id", () => {
    const result = run("vortex_offline_duplicates", { gameId: "skyrimse" });
    const dups = result["duplicateNexusMods"] as Array<Record<string, unknown>>;
    expect(dups).toHaveLength(1);
    expect(dups[0]?.["nexusModId"]).toBe(111);
    const first = dups[0] as Record<string, unknown>;
    expect((first["installs"] as unknown[]).length).toBe(2);
  });

  it("vortex_offline_stale reports recorded newestVersion candidates", () => {
    const result = run("vortex_offline_stale", { gameId: "skyrimse" });
    const candidates = result["candidates"] as Array<Record<string, unknown>>;
    expect(result["totalCandidates"]).toBe(1);
    expect(candidates[0]).toMatchObject({
      modId: "m1",
      installedVersion: "1.0",
      newestVersion: "2.0",
    });
  });

  it("vortex_offline_conflicts surfaces enabled dependency/variant mods", () => {
    const result = run("vortex_offline_conflicts", { gameId: "skyrimse" });
    const candidates = result["enabledDependencyOrVariantMods"] as Array<Record<string, unknown>>;
    expect(candidates.map((c) => c["modId"])).toEqual(["m3"]);
    expect(result["loadOrderTotal"]).toBe(2);
  });

  it("vortex_offline_history respects the limit and reports the total", () => {
    const result = run("vortex_offline_history", { limit: 1 });
    expect(result["total"]).toBe(2);
    expect(result["entries"]).toHaveLength(1);
  });

  it("vortex_offline_info returns paths plus the sanitized account summary", () => {
    const result = run("vortex_offline_info", { gameId: "skyrimse" });
    expect(result).toMatchObject({
      path: "C:/games/skyrim",
      store: "steam",
      installPath: "C:/staging/skyrimse",
      gameVersion: "1.6.1170",
      deployCounter: 7,
      needToDeploy: false,
      account: { name: "bob", userId: 42, isPremium: true, isSupporter: false },
    });
  });

  it("rejects unknown operations", () => {
    expect(() => executeOfflineOp(snapshot(), "vortex_offline_nope" as OfflineOp, {})).toThrowError(
      expect.objectContaining({ code: "unknown_operation" }),
    );
  });
});

describe("snapshotFromLiveState (live API fallback parser)", () => {
  it("vortex_offline_games lists live games with counts and active profiles", () => {
    const result = runLive("vortex_offline_games");
    expect(result["source"]).toBe(LIVE_FALLBACK_SOURCE);
    const games = result["games"] as Array<Record<string, unknown>>;
    expect(games[0]).toMatchObject({ gameId: "skyrimse", modCount: 3, activeProfileId: "p1" });
    expect(games[1]).toMatchObject({ gameId: "fallout4", modCount: 1 });
  });

  it("vortex_offline_profiles marks active and excludes pendingRemove profiles", () => {
    const result = runLive("vortex_offline_profiles", { gameId: "skyrimse" });
    const profiles = result["profiles"] as Array<Record<string, unknown>>;
    expect(profiles).toHaveLength(2);
    expect(profiles.find((p) => p["profileId"] === "p1")).toMatchObject({
      name: "Default",
      active: true,
    });
    expect(profiles.find((p) => p["profileId"] === "p2")).toMatchObject({ active: false });
  });

  it("vortex_offline_mods normalizes live aliases (version, string category/modId)", () => {
    const result = runLive("vortex_offline_mods", { gameId: "skyrimse" });
    expect(result["profileId"]).toBe("p1");
    expect(result["total"]).toBe(3);
    expect(result["enabledCount"]).toBe(2);
    const items = result["items"] as Array<Record<string, unknown>>;
    expect(items.find((m) => m["modId"] === "m1")).toMatchObject({
      name: "Mod One",
      nexusModId: 111,
      version: "1.0",
      category: "Gameplay",
      author: "Alice",
      enabled: true,
    });
    expect(items.find((m) => m["modId"] === "m2")).toMatchObject({
      nexusModId: 111,
      version: "0.9",
      enabled: false,
    });
  });

  it("vortex_offline_load_order returns the live file-based order by default", () => {
    const result = runLive("vortex_offline_load_order", { gameId: "skyrimse" });
    expect(result["kind"]).toBe("file-based");
    expect(result["profileId"]).toBe("p1");
    const entries = result["entries"] as Array<Record<string, unknown>>;
    expect(entries.map((e) => e["name"])).toEqual(["Helper Lib.esp", "ModOne.esp"]);
  });

  it("vortex_offline_load_order reads persistent.loadOrder per profile", () => {
    const result = runLive("vortex_offline_load_order", { gameId: "skyrimse", profileId: "p2" });
    expect(result["kind"]).toBe("plugin");
    expect(result["total"]).toBe(1);
  });

  it("vortex_offline_load_order maps the top-level plugin record for the active profile", () => {
    const noFileBased = {
      ...LIVE_STATE,
      persistent: { ...LIVE_STATE.persistent, loadOrders: undefined },
    };
    const result = executeOfflineOp(
      liveSnapshot(noFileBased),
      "vortex_offline_load_order",
      { gameId: "skyrimse" },
      LIVE_FALLBACK_SOURCE,
    ) as Record<string, unknown>;
    expect(result["kind"]).toBe("plugin");
    expect(result["profileId"]).toBe("p1");
    const entries = result["entries"] as Array<Record<string, unknown>>;
    expect(entries.map((e) => e["name"])).toEqual(["Helper Lib.esp", "ModOne.esp"]);
    expect(entries.find((e) => e["name"] === "ModOne.esp")).toMatchObject({ modId: "m1" });
  });

  it("vortex_offline_duplicates groups by coerced Nexus id", () => {
    const result = runLive("vortex_offline_duplicates", { gameId: "skyrimse" });
    const dups = result["duplicateNexusMods"] as Array<Record<string, unknown>>;
    expect(dups).toHaveLength(1);
    expect(dups[0]?.["nexusModId"]).toBe(111);
    expect(((dups[0] as Record<string, unknown>)["installs"] as unknown[]).length).toBe(2);
  });

  it("vortex_offline_stale reports live newestVersion candidates", () => {
    const result = runLive("vortex_offline_stale", { gameId: "skyrimse" });
    const candidates = result["candidates"] as Array<Record<string, unknown>>;
    expect(result["totalCandidates"]).toBe(1);
    expect(candidates[0]).toMatchObject({
      modId: "m1",
      installedVersion: "1.0",
      newestVersion: "2.0",
    });
  });

  it("vortex_offline_conflicts surfaces the live dependency/variant mod", () => {
    const result = runLive("vortex_offline_conflicts", { gameId: "skyrimse" });
    const candidates = result["enabledDependencyOrVariantMods"] as Array<Record<string, unknown>>;
    expect(candidates.map((c) => c["modId"])).toEqual(["m3"]);
    expect(result["loadOrderTotal"]).toBe(2);
  });

  it("vortex_offline_history and vortex_offline_info map live state without leaking secrets", () => {
    const history = runLive("vortex_offline_history", { limit: 1 });
    expect(history["total"]).toBe(2);
    expect(history["entries"]).toHaveLength(1);

    const info = runLive("vortex_offline_info", { gameId: "skyrimse" });
    expect(info).toMatchObject({
      path: "C:/games/skyrim",
      store: "steam",
      installPath: "C:/staging/skyrimse",
      gameVersion: "1.6.1170",
      deployCounter: 7,
      needToDeploy: false,
      account: { name: "bob", userId: 42, isPremium: true, isSupporter: false },
    });
    const serialized = JSON.stringify(info);
    expect(serialized).not.toContain("secret@example.com");
    expect(serialized).not.toContain("confidential-key-that-must-not-leak");
  });

  it("rejects state with no persistent hive", () => {
    for (const bad of [{}, null, undefined, { confidential: { account: {} } }, "nope"]) {
      expect(() => snapshotFromLiveState(bad)).toThrowError(
        expect.objectContaining({ code: "offline_unavailable", status: 503 }),
      );
    }
  });
});

describe("executeOfflineFromDisk live fallback", () => {
  it("falls back to live state on a locked-snapshot AppError, with honest source", async () => {
    const result = (await executeOfflineFromDisk(
      "vortex_offline_mods",
      { gameId: "skyrimse" },
      {
        loadSnapshot: lockedSnapshot,
        getLiveState: () => LIVE_STATE,
      },
    )) as Record<string, unknown>;
    expect(result["source"]).toBe("state.v2 snapshot (locked) via live Vortex API");
    expect(result["total"]).toBe(3);
    expect(result["enabledCount"]).toBe(2);
    const items = result["items"] as Array<Record<string, unknown>>;
    expect(items.find((m) => m["modId"] === "m1")).toMatchObject({
      category: "Gameplay",
      version: "1.0",
    });
  });

  it("falls back on a raw EBUSY errno from the snapshot copy", async () => {
    const ebusy = Object.assign(
      new Error("EBUSY: resource busy or locked, copyfile 'MANIFEST-000001'"),
      {
        code: "EBUSY",
      },
    );
    const result = (await executeOfflineFromDisk(
      "vortex_offline_games",
      {},
      {
        loadSnapshot: async () => {
          throw ebusy;
        },
        getLiveState: () => LIVE_STATE,
      },
    )) as Record<string, unknown>;
    expect(result["source"]).toBe(LIVE_FALLBACK_SOURCE);
    const games = result["games"] as Array<Record<string, unknown>>;
    expect(games[0]).toMatchObject({ gameId: "skyrimse", modCount: 3 });
  });

  it("never consults live state when the snapshot succeeds", async () => {
    let liveConsulted = false;
    const result = (await executeOfflineFromDisk(
      "vortex_offline_games",
      {},
      {
        loadSnapshot: async () => snapshot(),
        getLiveState: () => {
          liveConsulted = true;
          return LIVE_STATE;
        },
      },
    )) as Record<string, unknown>;
    expect(liveConsulted).toBe(false);
    expect(result["source"]).toBe(OFFLINE_SNAPSHOT_SOURCE);
  });

  it("propagates non-unavailable snapshot errors without falling back", async () => {
    let liveConsulted = false;
    await expect(
      executeOfflineFromDisk(
        "vortex_offline_games",
        {},
        {
          loadSnapshot: async () => {
            throw new AppError("db_corrupt", "LevelDB corruption.", 500);
          },
          getLiveState: () => {
            liveConsulted = true;
            return LIVE_STATE;
          },
        },
      ),
    ).rejects.toMatchObject({ code: "db_corrupt" });
    expect(liveConsulted).toBe(false);
  });

  it("does not fall back for op-level errors after a successful snapshot load", async () => {
    let liveConsulted = false;
    await expect(
      executeOfflineFromDisk(
        "vortex_offline_mods",
        {},
        {
          loadSnapshot: async () => snapshot(),
          getLiveState: () => {
            liveConsulted = true;
            return LIVE_STATE;
          },
        },
      ),
    ).rejects.toMatchObject({ code: "missing_game" });
    expect(liveConsulted).toBe(false);
  });

  it("returns a clear offline_unavailable when snapshot and live both fail", async () => {
    await expect(
      executeOfflineFromDisk(
        "vortex_offline_games",
        {},
        {
          loadSnapshot: lockedSnapshot,
          getLiveState: () => ({}),
        },
      ),
    ).rejects.toMatchObject({
      code: "offline_unavailable",
      status: 503,
      message: expect.stringContaining("Could not snapshot Vortex state"),
    });
    await expect(
      executeOfflineFromDisk(
        "vortex_offline_games",
        {},
        {
          loadSnapshot: lockedSnapshot,
          getLiveState: () => {
            throw new Error("Vortex store not initialized yet");
          },
        },
      ),
    ).rejects.toMatchObject({
      code: "offline_unavailable",
      message: expect.stringContaining("Vortex store not initialized yet"),
    });
  });

  it("without a live getter, snapshot errors propagate unchanged (previous behavior)", async () => {
    await expect(
      executeOfflineFromDisk("vortex_offline_games", {}, { loadSnapshot: lockedSnapshot }),
    ).rejects.toMatchObject({
      code: "state_unavailable",
    });
  });
});

describe("isSnapshotUnavailableError / liveStateFromApi", () => {
  it("classifies only locked/unavailable snapshot errors", () => {
    expect(isSnapshotUnavailableError(new AppError("state_unavailable", "x", 503))).toBe(true);
    expect(isSnapshotUnavailableError(new AppError("offline_unavailable", "x", 503))).toBe(true);
    expect(isSnapshotUnavailableError(new AppError("db_corrupt", "x", 500))).toBe(false);
    for (const code of ["EBUSY", "EACCES", "EPERM", "ENOENT"]) {
      expect(isSnapshotUnavailableError(Object.assign(new Error(code), { code }))).toBe(true);
    }
    expect(isSnapshotUnavailableError(Object.assign(new Error("EIO"), { code: "EIO" }))).toBe(
      false,
    );
    expect(isSnapshotUnavailableError(new Error("boom"))).toBe(false);
    expect(isSnapshotUnavailableError(null)).toBe(false);
    expect(isSnapshotUnavailableError("EBUSY")).toBe(false);
  });

  it("liveStateFromApi prefers getState, falls back to store.getState", () => {
    const viaGet = { marker: "get" };
    const viaStore = { marker: "store" };
    expect(liveStateFromApi({ getState: () => viaGet, store: { getState: () => viaStore } })).toBe(
      viaGet,
    );
    expect(liveStateFromApi({ store: { getState: () => viaStore } })).toBe(viaStore);
    expect(() => liveStateFromApi({})).toThrowError(
      expect.objectContaining({ code: "offline_unavailable" }),
    );
    expect(() => liveStateFromApi(null)).toThrowError(
      expect.objectContaining({ code: "offline_unavailable" }),
    );
  });
});

describe("defaultStateDir", () => {
  it("honors VORTEX_STATE_DIR first", () => {
    expect(defaultStateDir({ VORTEX_STATE_DIR: "X:/custom/state.v2" }, "win32")).toBe(
      "X:/custom/state.v2",
    );
  });

  it("resolves the Windows Vortex userData location", () => {
    const dir = defaultStateDir({ APPDATA: "C:\\Users\\u\\AppData\\Roaming" }, "win32");
    expect(dir).toContain("Vortex");
    expect(dir).toContain("state.v2");
    expect(dir.startsWith("C:\\Users\\u\\AppData\\Roaming")).toBe(true);
  });

  it("resolves darwin and linux locations", () => {
    expect(defaultStateDir({}, "darwin").endsWith(path.join("Vortex", "state.v2"))).toBe(true);
    expect(defaultStateDir({ XDG_CONFIG_HOME: "/xdg" }, "linux")).toBe(
      path.join("/xdg", "Vortex", "state.v2"),
    );
  });
});

describe("snapshotCopy", () => {
  it("throws state_unavailable (503) for a missing source dir", async () => {
    await expect(snapshotCopy("C:/definitely/not/a/real/state.v2")).rejects.toMatchObject({
      code: "state_unavailable",
      status: 503,
    });
  });
});

describe("live LevelDB round-trip (classic-level)", () => {
  let available = false;
  let liveDir: string | undefined;

  beforeAll(async () => {
    try {
      const { ClassicLevel } = await import("classic-level");
      liveDir = await mkdtemp(path.join(os.tmpdir(), "vortex-offline-test-"));
      const db = new ClassicLevel(liveDir, { keyEncoding: "utf8", valueEncoding: "utf8" });
      await db.open();
      for (const [key, value] of Object.entries(FIXTURE)) {
        await db.put(key, value);
      }
      await db.close();
      available = true;
    } catch {
      available = false;
    }
  }, 30_000);

  afterAll(async () => {
    if (liveDir) {
      await rm(liveDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("reads a synthetic state.v2 through snapshot-copy + LevelDB", async () => {
    if (!available || !liveDir) {
      // classic-level prebuild unavailable in this runtime (optional dep):
      // the pure-parser tests above still cover the parsing logic.
      return;
    }
    const snap = await loadLiveSnapshot(liveDir);
    const games = executeOfflineOp(snap, "vortex_offline_games", {}) as {
      games: Array<Record<string, unknown>>;
    };
    expect(games.games[0]).toMatchObject({
      gameId: "skyrimse",
      modCount: 3,
      activeProfileId: "p1",
    });
    const mods = executeOfflineOp(snap, "vortex_offline_mods", { gameId: "skyrimse" }) as {
      enabledCount: number;
    };
    expect(mods.enabledCount).toBe(2);
  }, 30_000);

  it("classicLevelFromModule normalizes CJS/ESM interop shapes", () => {
    expect(classicLevelFromModule({ ClassicLevel: FakeClassicLevel })).toBe(FakeClassicLevel);
    expect(classicLevelFromModule({ default: { ClassicLevel: FakeClassicLevel } })).toBe(
      FakeClassicLevel,
    );
    expect(classicLevelFromModule({ default: FakeClassicLevel })).toBe(FakeClassicLevel);
    expect(classicLevelFromModule({})).toBeUndefined();
    expect(classicLevelFromModule(undefined)).toBeUndefined();
    expect(classicLevelFromModule(null)).toBeUndefined();
  });

  it("AppError shape is stable", () => {
    const err = new AppError("offline_unavailable", "x", 503);
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe("offline_unavailable");
  });
});
