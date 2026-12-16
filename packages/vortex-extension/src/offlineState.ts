import { constants as fsConstants } from "node:fs";
import { access, copyFile, cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { AppError } from "./bridgeRpc";

// ---------------------------------------------------------------------------
// Attribution: offline state.v2 reading, adapted from bimoalfarrabi's fork.
//
// The `vortex_offline_*` tool names, the state.v2 key layout
// (`persistent###mods###<gameId>###<modId>###attributes###...`), and the
// snapshot-copy discipline below are adapted from the MIT-licensed
// bimoalfarrabi/vortex-nexus-mcp fork (itself a fork of iheanyi/nexusmods-mcp
// by Iheanyi Ekechukwu), specifically src/state.ts and src/offline.ts at
// commit cbe7877 ("feat: offline Vortex state access").
//
// MIT notice (required): Copyright (c) Iheanyi Ekechukwu. Permission is
// hereby granted, free of charge, to any person obtaining a copy of this
// software to use, copy, modify, merge, publish, distribute, sublicense,
// and/or sell copies, subject to including the copyright and permission
// notice in all copies or substantial portions. THE SOFTWARE IS PROVIDED
// "AS IS", WITHOUT WARRANTY OF ANY KIND.
//
// Adaptations for this GPL-3.0 extension (deliberate, not verbatim):
// - The pure parser works on an in-memory key/value snapshot
//   (Map<string, unknown>), so it is unit-testable with synthetic fixtures
//   and never needs Vortex (or the user's real profile) to run.
// - Reading the live LevelDB is lazy and optional: `classic-level` is a
//   native module, so it is dynamically imported only when an offline tool
//   is actually called. classic-level 3.x ships an N-API prebuild
//   (`prebuilds/win32-x64/classic-level.node`), which loads under both
//   plain Node and Electron — `pnpm run build` packages that prebuild
//   (plus classic-level's JS dependency closure) as
//   `dist/node_modules/classic-level/**` via
//   scripts/package-classic-level.mjs, so the installed plugin folder
//   carries it next to index.js. If it is still unavailable or mismatched,
//   the tools fail with a clear `offline_unavailable` error instead of
//   crashing extension load. The upstream parser logic (prefix scans,
//   field joins) is unchanged in behavior.
// - defaultStateDir covers win32/darwin/linux Vortex userData locations
//   (upstream only derived a Linux /mnt/c path and ~/.config).
// - This module is strictly read-only: it snapshot-copies state.v2 to a
//   temp dir, opens the copy, and discards it. The live directory is never
//   opened (see the hard rule noted at snapshotCopy below).
// ---------------------------------------------------------------------------

export type Json = unknown;

export type OfflineOp =
  | "vortex_offline_games"
  | "vortex_offline_profiles"
  | "vortex_offline_mods"
  | "vortex_offline_load_order"
  | "vortex_offline_conflicts"
  | "vortex_offline_duplicates"
  | "vortex_offline_stale"
  | "vortex_offline_history"
  | "vortex_offline_info";

export const offlineOps: OfflineOp[] = [
  "vortex_offline_games",
  "vortex_offline_profiles",
  "vortex_offline_mods",
  "vortex_offline_load_order",
  "vortex_offline_conflicts",
  "vortex_offline_duplicates",
  "vortex_offline_stale",
  "vortex_offline_history",
  "vortex_offline_info",
];

export function isOfflineOp(op: string): op is OfflineOp {
  return (offlineOps as string[]).includes(op);
}

// --- value helpers (bimo state.ts, same semantics) --------------------------

export function asRecord(v: Json): Record<string, Json> | undefined {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, Json>)
    : undefined;
}

export function str(v: Json): string | undefined {
  return typeof v === "string" ? v : undefined;
}

export function num(v: Json): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

export function bool(v: Json): boolean | undefined {
  return typeof v === "boolean" ? v : undefined;
}

function parseValue(raw: unknown): Json {
  if (typeof raw !== "string") {
    return raw;
  }
  try {
    return JSON.parse(raw) as Json;
  } catch {
    return raw;
  }
}

/** Builds a parsed snapshot from raw LevelDB string values (test/live seam). */
export function parseSnapshotEntries(raw: Record<string, string>): Map<string, Json> {
  const entries = new Map<string, Json>();
  for (const [key, value] of Object.entries(raw)) {
    entries.set(key, parseValue(value));
  }
  return entries;
}

// --- pure snapshot parser -----------------------------------------------------
// Same joins as bimo state.ts, expressed over Map entries instead of a live
// ClassicLevel iterator. Keys keep the `###` nesting Vortex's LevelDB store
// uses (redux-persist style flattened paths).

export interface OfflineModRecord {
  id: string;
  name?: string;
  nexusModId?: number;
  version?: string;
  category?: number;
  author?: string;
  source?: string;
  state?: string;
  description?: string;
  endorsed?: string;
  collectionSlug?: string;
  variant?: string;
  installedAsDependency?: boolean;
  isPrimary?: boolean;
  fileName?: string;
  fileSize?: number;
}

export interface OfflineLoadOrderEntry {
  id: string;
  name?: string;
  enabled?: boolean;
  modId?: string;
  locked?: boolean;
  prefix?: string;
}

export class OfflineSnapshot {
  constructor(private readonly entries: Map<string, Json>) {}

  scanPrefix(prefix: string): Array<[string, Json]> {
    const out: Array<[string, Json]> = [];
    for (const [key, value] of this.entries) {
      if (key.startsWith(prefix)) {
        out.push([key, value]);
      }
    }
    out.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return out;
  }

  getValue(key: string): Json {
    return this.entries.get(key);
  }

  listMods(gameId: string): OfflineModRecord[] {
    const prefix = `persistent###mods###${gameId}###`;
    const byId = new Map<string, OfflineModRecord & { attrs: Record<string, Json> }>();
    for (const [key, val] of this.scanPrefix(prefix)) {
      const rest = key.slice(prefix.length);
      const parts = rest.split("###");
      const modId = parts[0];
      if (!modId) {
        continue;
      }
      const rec =
        byId.get(modId) ??
        ({ id: modId, attrs: {} } as OfflineModRecord & { attrs: Record<string, Json> });
      byId.set(modId, rec);
      const field = parts.slice(1).join("###");
      if (field.startsWith("attributes###")) {
        rec.attrs[field.slice("attributes###".length)] = val;
      } else if (field === "state") {
        rec.state = str(val);
      }
    }
    for (const rec of byId.values()) {
      const a = rec.attrs;
      rec.name = str(a["modName"]) ?? str(a["name"]);
      rec.nexusModId = num(a["modId"]);
      rec.version = str(a["modVersion"]);
      rec.category = num(a["category"]);
      rec.author = str(a["author"]);
      rec.source = str(a["source"]);
      rec.description = str(a["description"]);
      rec.endorsed = str(a["endorsed"]);
      rec.collectionSlug = str(a["collectionSlug"]);
      rec.variant = str(a["variant"]);
      rec.installedAsDependency = bool(a["installedAsDependency"]);
      rec.isPrimary = bool(a["isPrimary"]);
      rec.fileName = str(a["fileName"]);
      rec.fileSize = num(a["fileSize"]);
    }
    return [...byId.values()].map(({ attrs: _attrs, ...rest }) => rest);
  }

  listProfilesState(gameId?: string): Array<{
    profileId: string;
    gameId?: string;
    name?: string;
    lastActivated?: number;
  }> {
    const profiles: Record<string, Record<string, Json>> = {};
    for (const [key, val] of this.scanPrefix("persistent###profiles###")) {
      const rest = key.slice("persistent###profiles###".length);
      const pid = rest.split("###")[0];
      if (!pid) {
        continue;
      }
      let rec = profiles[pid];
      if (rec === undefined) {
        rec = {};
        profiles[pid] = rec;
      }
      const field = rest.slice(pid.length + 3);
      if (field.startsWith("modState###")) {
        continue; // handled by profileMods
      }
      rec[field] = val;
    }
    return Object.entries(profiles)
      .filter(([_pid, r]) => !gameId || r["gameId"] === gameId)
      .map(([profileId, r]) => ({
        profileId,
        gameId: str(r["gameId"]),
        name: str(r["name"]),
        lastActivated: num(r["lastActivated"]),
      }));
  }

  profileMods(
    profileId: string,
  ): Map<string, { enabled?: boolean; enabledTime?: number; disabledTime?: number }> {
    const prefix = `persistent###profiles###${profileId}###modState###`;
    const map = new Map<
      string,
      { enabled?: boolean; enabledTime?: number; disabledTime?: number }
    >();
    for (const [key, val] of this.scanPrefix(prefix)) {
      const rest = key.slice(prefix.length);
      const idx = rest.lastIndexOf("###");
      if (idx < 0) {
        continue;
      }
      const modId = rest.slice(0, idx);
      const field = rest.slice(idx + 3);
      let rec = map.get(modId);
      if (rec === undefined) {
        rec = {};
        map.set(modId, rec);
      }
      if (field === "enabled") {
        rec.enabled = bool(val);
      } else if (field === "enabledTime") {
        rec.enabledTime = num(val);
      } else if (field === "disabledTime") {
        rec.disabledTime = num(val);
      }
    }
    return map;
  }

  activeProfileId(gameId: string): string | undefined {
    return str(this.getValue(`settings###profiles###lastActiveProfile###${gameId}`));
  }

  categories(gameId: string): Map<number, string> {
    const prefix = `persistent###categories###${gameId}###`;
    const map = new Map<number, string>();
    for (const [key, val] of this.scanPrefix(prefix)) {
      const rest = key.slice(prefix.length);
      const [cid, field] = rest.split("###");
      if (field === "name" && cid !== undefined) {
        const n = Number(cid);
        if (Number.isFinite(n)) {
          map.set(n, str(val) ?? "");
        }
      }
    }
    return map;
  }

  loadOrder(
    profileId: string,
    deployer?: string,
  ): { kind: "plugin" | "file-based"; entries: OfflineLoadOrderEntry[]; key?: string } {
    if (deployer) {
      const key = `persistent###loadOrders###${profileId}###${deployer}`;
      const v = this.getValue(key);
      if (Array.isArray(v)) {
        return { kind: "file-based", entries: v as OfflineLoadOrderEntry[], key };
      }
    }
    const prefix = `persistent###loadOrders###${profileId}###`;
    const deployerKeys = [...new Set(this.scanPrefix(prefix).map(([k]) => k.slice(prefix.length)))];
    const found: Array<{ key: string; entries: OfflineLoadOrderEntry[] }> = [];
    for (const d of deployerKeys) {
      const v = this.getValue(`${prefix}${d}`);
      if (Array.isArray(v) && v.length) {
        found.push({ key: `${prefix}${d}`, entries: v as OfflineLoadOrderEntry[] });
      }
    }
    if (found[0]) {
      return { kind: "file-based", entries: found[0].entries, key: found[0].key };
    }
    if (deployerKeys[0]) {
      return { kind: "file-based", entries: [], key: `${prefix}${deployerKeys[0]}` };
    }
    const pluginKey = `persistent###loadOrder###${profileId}`;
    const pv = this.getValue(pluginKey);
    if (Array.isArray(pv)) {
      return { kind: "plugin", entries: pv as OfflineLoadOrderEntry[], key: pluginKey };
    }
    return { kind: "file-based", entries: [] };
  }

  gamePaths(gameId: string): {
    gameId: string;
    path?: string;
    store?: string;
    installPath?: string;
    gameVersion?: string;
    deployCounter?: number;
    needToDeploy?: boolean;
  } {
    return {
      gameId,
      path: str(this.getValue(`settings###gameMode###discovered###${gameId}###path`)),
      store: str(this.getValue(`settings###gameMode###discovered###${gameId}###store`)),
      installPath: str(this.getValue(`settings###mods###installPath###${gameId}`)),
      gameVersion: str(this.getValue(`persistent###gameMode###versions###${gameId}`)),
      deployCounter: num(this.getValue(`persistent###deployment###deploymentCounter###${gameId}`)),
      needToDeploy: bool(this.getValue(`persistent###deployment###needToDeploy###${gameId}`)),
    };
  }

  listGames(): Array<{ gameId: string; modCount: number }> {
    const prefix = "persistent###mods###";
    const games = new Set<string>();
    for (const [key] of this.scanPrefix(prefix)) {
      const gid = key.slice(prefix.length).split("###")[0];
      if (gid) {
        games.add(gid);
      }
    }
    return [...games]
      .map((gameId) => ({ gameId, modCount: this.listMods(gameId).length }))
      .toSorted((a, b) => b.modCount - a.modCount);
  }

  history(limit = 50): { entries: Json[]; total: number } {
    const v = this.getValue("persistent###history###historyStacks###mods");
    if (!Array.isArray(v)) {
      return { entries: [], total: 0 };
    }
    return { entries: v.slice(0, limit), total: v.length };
  }

  userInfo(): Record<string, Json> {
    const out: Record<string, Json> = {};
    for (const [k, v] of this.scanPrefix("persistent###nexus###userInfo###")) {
      out[k.slice("persistent###nexus###userInfo###".length)] = v;
    }
    return out;
  }
}

// --- operation dispatch (same inputs/outputs as bimo offline.ts) --------------

function getStr(input: Record<string, unknown>, key: string): string | undefined {
  const v = input[key];
  return typeof v === "string" && v.length ? v : undefined;
}

function getInt(input: Record<string, unknown>, key: string, def: number, max: number): number {
  const v = input[key];
  const n = typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : def;
  return Math.max(0, Math.min(max, n));
}

function gameIdOf(input: Record<string, unknown>): string {
  const g = getStr(input, "gameId") ?? getStr(input, "game");
  if (!g) {
    throw new AppError(
      "missing_game",
      "Provide gameId (Vortex slug, e.g. cyberpunk2077). Use vortex_offline_games to list.",
      400,
    );
  }
  return g;
}

function modsFor(snapshot: OfflineSnapshot, gameId: string, profileId?: string) {
  const mods = snapshot.listMods(gameId);
  const pid = profileId ?? snapshot.activeProfileId(gameId);
  const pm = pid ? snapshot.profileMods(pid) : new Map<string, { enabled?: boolean }>();
  const cats = snapshot.categories(gameId);
  const rows = mods.map((m) => ({
    modId: m.id,
    name: m.name,
    nexusModId: m.nexusModId,
    version: m.version,
    category: m.category !== undefined ? (cats.get(m.category) ?? m.category) : undefined,
    author: m.author,
    enabled: pm.get(m.id)?.enabled ?? false,
    state: m.state,
    source: m.source,
    collectionSlug: m.collectionSlug,
    variant: m.variant,
    isPrimary: m.isPrimary,
    fileName: m.fileName,
    fileSize: m.fileSize,
  }));
  return { rows, profileId: pid };
}

export function executeOfflineOp(
  snapshot: OfflineSnapshot,
  operation: OfflineOp,
  input: unknown,
): unknown {
  const inp = (input ?? {}) as Record<string, unknown>;
  switch (operation) {
    case "vortex_offline_games": {
      const games = snapshot.listGames();
      return {
        source: "state.v2 snapshot",
        games: games.map((g) => ({ ...g, activeProfileId: snapshot.activeProfileId(g.gameId) })),
      };
    }
    case "vortex_offline_profiles": {
      const profiles = snapshot.listProfilesState(getStr(inp, "gameId"));
      const activeByGame: Record<string, string> = {};
      for (const p of profiles) {
        if (p.gameId) {
          activeByGame[p.gameId] =
            snapshot.activeProfileId(p.gameId) ?? activeByGame[p.gameId] ?? "";
        }
      }
      return {
        source: "state.v2 snapshot",
        profiles: profiles.map((p) => ({
          ...p,
          active: p.gameId ? activeByGame[p.gameId] === p.profileId : false,
        })),
      };
    }
    case "vortex_offline_mods": {
      const gameId = gameIdOf(inp);
      const { rows, profileId: pid } = modsFor(snapshot, gameId, getStr(inp, "profileId"));
      const offset = getInt(inp, "offset", 0, 100_000);
      const limit = Math.max(1, Math.min(200, getInt(inp, "limit", 50, 200)));
      return {
        source: "state.v2 snapshot",
        gameId,
        profileId: pid,
        items: rows.slice(offset, offset + limit),
        total: rows.length,
        enabledCount: rows.filter((r) => r.enabled).length,
        nextOffset: offset + limit < rows.length ? offset + limit : null,
      };
    }
    case "vortex_offline_load_order": {
      const gameId = gameIdOf(inp);
      const pid = getStr(inp, "profileId") ?? snapshot.activeProfileId(gameId);
      if (!pid) {
        throw new AppError(
          "no_active_profile",
          `No active profile recorded for game "${gameId}".`,
          404,
        );
      }
      const lo = snapshot.loadOrder(pid, getStr(inp, "deployer"));
      return {
        source: "state.v2 snapshot",
        gameId,
        profileId: pid,
        kind: lo.kind,
        key: lo.key,
        entries: lo.entries,
        total: lo.entries.length,
      };
    }
    case "vortex_offline_duplicates": {
      const gameId = gameIdOf(inp);
      const mods = snapshot.listMods(gameId);
      const byNexus = new Map<number, OfflineModRecord[]>();
      const byName = new Map<string, OfflineModRecord[]>();
      for (const m of mods) {
        if (m.nexusModId !== undefined) {
          let group = byNexus.get(m.nexusModId);
          if (group === undefined) {
            group = [];
            byNexus.set(m.nexusModId, group);
          }
          group.push(m);
        }
        if (m.name) {
          const key = m.name.toLowerCase();
          let group = byName.get(key);
          if (group === undefined) {
            group = [];
            byName.set(key, group);
          }
          group.push(m);
        }
      }
      return {
        source: "state.v2 snapshot",
        gameId,
        duplicateNexusMods: [...byNexus.entries()]
          .filter(([, v]) => v.length > 1)
          .map(([nexusModId, v]) => ({
            nexusModId,
            installs: v.map((m) => ({ modId: m.id, name: m.name, version: m.version })),
          })),
        duplicateNames: [...byName.entries()]
          .filter(([, v]) => v.length > 1)
          .map(([name, v]) => ({
            name,
            installs: v.map((m) => ({ modId: m.id, nexusModId: m.nexusModId, version: m.version })),
          })),
      };
    }
    case "vortex_offline_stale": {
      const gameId = gameIdOf(inp);
      const mods = snapshot.listMods(gameId);
      const stale: Array<{
        modId: string;
        name?: string;
        nexusModId?: number;
        installedVersion?: string;
        newestVersion?: string;
        note: string;
      }> = [];
      for (const [key, val] of snapshot.scanPrefix(`persistent###mods###${gameId}###`)) {
        const rest = key.slice(`persistent###mods###${gameId}###`.length);
        const parts = rest.split("###");
        const modId = parts[0];
        if (!modId) {
          continue;
        }
        const field = parts.slice(1).join("###");
        if (field !== "attributes###newestVersion" && field !== "attributes###newestFileId") {
          continue;
        }
        const mod = mods.find((m) => m.id === modId);
        if (!mod) {
          continue;
        }
        stale.push({
          modId,
          name: mod.name,
          nexusModId: mod.nexusModId,
          installedVersion: mod.version,
          newestVersion: field.endsWith("newestVersion")
            ? str(val)
            : num(val) !== undefined
              ? String(num(val))
              : undefined,
          note: field.endsWith("newestFileId")
            ? "newer Nexus file known (fileId mismatch)"
            : "newer Nexus version recorded in DB",
        });
      }
      return {
        source: "state.v2 snapshot",
        gameId,
        candidates: stale,
        totalCandidates: stale.length,
      };
    }
    case "vortex_offline_conflicts": {
      const gameId = gameIdOf(inp);
      const { rows, profileId: pid } = modsFor(snapshot, gameId, getStr(inp, "profileId"));
      // Vortex does not persist resolved conflicts; report the candidates
      // most likely to need a check (same limitation note as upstream).
      const candidates = rows.filter(
        (r) =>
          r.enabled &&
          (r.isPrimary === false || (r as Record<string, unknown>)["variant"] !== undefined),
      );
      const names: string[] = [];
      if (pid) {
        for (const e of snapshot.loadOrder(pid).entries) {
          if (e.name) {
            names.push(e.name);
          }
        }
      }
      return {
        source: "state.v2 snapshot",
        gameId,
        profileId: pid,
        note: "Vortex stores no resolved conflict graph (all mod rules are empty in this database). The following are the enabled mods most likely to need a conflict check via the Nexus API or the Plugins tab.",
        enabledDependencyOrVariantMods: candidates,
        loadOrderNames: names.slice(0, 200),
        loadOrderTotal: names.length,
      };
    }
    case "vortex_offline_history": {
      const limit = Math.max(1, Math.min(200, getInt(inp, "limit", 50, 200)));
      return { source: "state.v2 snapshot", ...snapshot.history(limit) };
    }
    case "vortex_offline_info": {
      const gameId = gameIdOf(inp);
      const acct = snapshot.userInfo();
      return {
        source: "state.v2 snapshot",
        ...snapshot.gamePaths(gameId),
        account: {
          name: str(acct["name"]),
          userId:
            num(acct["userId"]) ??
            (typeof acct["userId"] === "string" ? acct["userId"] : undefined),
          isPremium: bool(acct["isPremium"]),
          isSupporter: bool(acct["isSupporter"]),
        },
      };
    }
    default:
      throw new AppError(
        "unknown_operation",
        `Unknown offline operation: ${String(operation)}`,
        400,
      );
  }
}

// --- live LevelDB snapshot loading (optional native dependency) ----------------

export function defaultStateDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (env.VORTEX_STATE_DIR) {
    return env.VORTEX_STATE_DIR;
  }
  if (platform === "win32") {
    const appData = env.APPDATA || path.join(homedir(), "AppData", "Roaming");
    return path.join(appData, "Vortex", "state.v2");
  }
  if (platform === "darwin") {
    return path.join(homedir(), "Library", "Application Support", "Vortex", "state.v2");
  }
  const configHome = env.XDG_CONFIG_HOME || path.join(homedir(), ".config");
  return path.join(configHome, "Vortex", "state.v2");
}

/**
 * HARD RULE (learned upstream the hard way): never open() the live
 * directory. Even { readOnly: true } triggers WAL recovery and rewrites
 * CURRENT/MANIFEST/LOG. Always snapshot-copy to a temp dir first, open the
 * copy, discard it.
 */
export async function snapshotCopy(sourceDir: string): Promise<string> {
  try {
    await access(sourceDir, fsConstants.R_OK);
    const tmp = await mkdtemp(path.join(tmpdir(), "vortex-state-"));
    const entries = await readdir(sourceDir, { withFileTypes: true });
    for (const entry of entries) {
      // Skip the LOCK inode: leveldb's own LockFile on the copy would
      // otherwise block our open in the same temp dir name family.
      if (entry.name === "LOCK") {
        continue;
      }
      const src = path.join(sourceDir, entry.name);
      const dest = path.join(tmp, entry.name);
      const copyWithRetry = async (): Promise<void> => {
        let lastErr: unknown;
        for (let attempt = 0; attempt < 8; attempt++) {
          try {
            if (entry.isDirectory()) {
              await cp(src, dest, { recursive: true, dereference: false });
            } else {
              await copyFile(src, dest);
            }
            return;
          } catch (err) {
            lastErr = err;
            const code = (err as NodeJS.ErrnoException).code;
            if (code !== "EBUSY" && code !== "EPERM" && code !== "EACCES") {
              throw err;
            }
            if (attempt < 7) {
              await new Promise((resolve) => setTimeout(resolve, 250));
            }
          }
        }
        throw lastErr;
      };
      try {
        await copyWithRetry();
      } catch (err) {
        // Live Vortex holds its active WAL (.log) and MANIFEST open on
        // Windows; copying them fails EBUSY/EACCES even after retries.
        // Skip locked .log files only: the snapshot then reflects the last
        // flushed SSTable state (slightly stale, still consistent). Locked
        // MANIFEST/CURRENT/.ldb files fail the snapshot after retries.
        const code = (err as NodeJS.ErrnoException).code;
        if (entry.name.endsWith(".log") && (code === "EBUSY" || code === "EPERM" || code === "EACCES")) {
          continue;
        }
        throw err;
      }
    }
    return tmp;
  } catch {
    throw new AppError(
      "state_unavailable",
      `Could not snapshot Vortex state at ${sourceDir}. Is Vortex installed and is the path readable?`,
      503,
    );
  }
}

interface ClassicLevelLike {
  open(): Promise<void>;
  close(): Promise<void>;
  iterator(options: { gte?: string; lt?: string }): AsyncIterable<[string, string]>;
}

type ClassicLevelCtor = new (
  location: string,
  options: { keyEncoding: string; valueEncoding: string },
) => ClassicLevelLike;

/**
 * Normalizes whatever a dynamic import of the CJS `classic-level` package
 * hands back: `exports.ClassicLevel = …` may surface as a named export, on
 * `.default`, or as the whole `module.exports` on `.default`, depending on
 * whether the runtime's CJS→ESM interop detected the named export.
 */
export function classicLevelFromModule(mod: unknown): ClassicLevelCtor | undefined {
  if (mod === null || typeof mod !== "object") {
    return undefined;
  }
  const m = mod as { ClassicLevel?: unknown; default?: unknown };
  if (typeof m.ClassicLevel === "function") {
    return m.ClassicLevel as ClassicLevelCtor;
  }
  if (typeof m.default === "function") {
    return m.default as ClassicLevelCtor;
  }
  if (m.default !== null && typeof m.default === "object") {
    const inner = (m.default as { ClassicLevel?: unknown }).ClassicLevel;
    if (typeof inner === "function") {
      return inner as ClassicLevelCtor;
    }
  }
  return undefined;
}

async function loadClassicLevel(): Promise<ClassicLevelCtor> {
  // Dynamic, optional: a missing package or a native (N-API) mismatch must
  // surface as a clear tool error, not fail extension load.
  const attempts: Array<() => Promise<unknown>> = [
    // Standard resolution first: in dev this finds the repo's
    // node_modules; in the installed plugin it finds the packaged
    // <plugin>/node_modules/classic-level sitting next to index.js.
    () => import("classic-level"),
  ];
  // Explicit fallback relative to this bundle: <bundleDir>/node_modules/…
  // covers the packaged layout (dist/ flattened to the plugin root, or
  // unflattened dist/) even if the host's module resolution differs.
  const here = typeof __dirname !== "undefined" ? __dirname : process.cwd();
  for (const candidateDir of [here, path.join(here, "..")]) {
    const entry = path.join(candidateDir, "node_modules", "classic-level", "index.js");
    attempts.push(() => import(pathToFileURL(entry).href));
  }
  for (const attempt of attempts) {
    try {
      const ctor = classicLevelFromModule(await attempt());
      if (ctor) {
        return ctor;
      }
    } catch {
      // try the next candidate; the clear error below is the last resort
    }
  }
  const versions = process.versions;
  const runtime =
    `${process.platform}-${process.arch} node=${versions.node ?? "?"} ` +
    `napi=${versions.napi ?? "?"} modules=${versions.modules ?? "?"}` +
    (versions.electron ? ` electron=${versions.electron}` : "");
  throw new AppError(
    "offline_unavailable",
    "classic-level is not available in this runtime, so the live state.v2 database cannot be read. " +
      `Runtime: ${runtime}. The packaged plugin ships classic-level's win32-x64 N-API prebuild in ` +
      "node_modules/classic-level; reinstall with `pnpm run build` + `pnpm run install-plugin`, " +
      "or read state with the live MCP tools while Vortex is running.",
    503,
  );
}

/** Loads the full live state.v2 snapshot into parsed entries (copy-then-open). */
export async function loadLiveSnapshot(
  stateDir: string = defaultStateDir(),
): Promise<OfflineSnapshot> {
  const ClassicLevel = await loadClassicLevel();
  const tmp = await snapshotCopy(stateDir);
  const db = new ClassicLevel(tmp, { keyEncoding: "utf8", valueEncoding: "utf8" });
  try {
    await db.open();
    const raw: Record<string, string> = {};
    for await (const [key, value] of db.iterator({})) {
      raw[key] = value;
    }
    return new OfflineSnapshot(parseSnapshotEntries(raw));
  } finally {
    try {
      await db.close();
    } catch {
      // already closed
    }
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** MCP-tool entry point: load the live snapshot, then run the pure parser. */
export async function executeOfflineFromDisk(
  operation: OfflineOp,
  input: unknown,
): Promise<unknown> {
  const snapshot = await loadLiveSnapshot();
  return executeOfflineOp(snapshot, operation, input);
}
