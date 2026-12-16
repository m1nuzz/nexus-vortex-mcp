import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { AppError } from "./bridgeRpc";
import {
  OfflineSnapshot,
  classicLevelFromModule,
  defaultStateDir,
  executeOfflineOp,
  loadLiveSnapshot,
  parseSnapshotEntries,
  snapshotCopy,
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
