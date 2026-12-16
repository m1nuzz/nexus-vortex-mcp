import { constants as fsConstants } from 'node:fs';
import { access, copyFile, cp, mkdtemp, readdir, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';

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
// Facade adaptation notes (MIT, deliberate):
// - The pure parser works on an in-memory key/value snapshot
//   (Map<string, unknown>), so it is unit-testable with synthetic fixtures
//   and never needs Vortex (or the user's real profile) to run.
// - This module lives in the standalone facade process, not inside Vortex.
//   Reading the live LevelDB is lazy: `classic-level` is a normal facade
//   dependency dynamically imported only when an offline tool is called, so
//   a missing/broken native build surfaces as a clear `offline_unavailable`
//   tool error instead of crashing server startup.
// - This module is strictly read-only against the live directory: it
//   snapshot-copies state.v2 to a temp dir, opens the copy for reading,
//   and discards it. The live directory is never opened (see the hard rule
//   noted at snapshotCopy below). This matters because a running Vortex
//   holds its LevelDB lock on Windows (active WAL `.log` and MANIFEST are
//   EBUSY-locked); offline reads therefore work best with Vortex closed
//   and degrade to a clear error while the lock is held.
// ---------------------------------------------------------------------------

/** Local tool-error type (code + HTTP-ish status), mirroring facade error text. */
export class OfflineError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 500) {
    super(message);
    this.name = 'OfflineError';
    this.code = code;
    this.status = status;
  }
}

export type Json = unknown;

export type OfflineOp =
  | 'vortex_offline_games'
  | 'vortex_offline_profiles'
  | 'vortex_offline_mods'
  | 'vortex_offline_load_order'
  | 'vortex_offline_conflicts'
  | 'vortex_offline_duplicates'
  | 'vortex_offline_stale'
  | 'vortex_offline_history'
  | 'vortex_offline_info';

export const offlineOps: OfflineOp[] = [
  'vortex_offline_games',
  'vortex_offline_profiles',
  'vortex_offline_mods',
  'vortex_offline_load_order',
  'vortex_offline_conflicts',
  'vortex_offline_duplicates',
  'vortex_offline_stale',
  'vortex_offline_history',
  'vortex_offline_info',
];

export function isOfflineOp(op: string): op is OfflineOp {
  return (offlineOps as string[]).includes(op);
}

// --- tool definitions (names/descriptions/annotations unchanged from the ---
// --- former proxy defs; handlers are local now, see server.ts)          ---

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export interface OfflineToolDef {
  name: OfflineOp;
  description: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  schema: any;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
}

export const OFFLINE_TOOLS: OfflineToolDef[] = [
  {
    name: 'vortex_offline_games',
    description: 'List games known to Vortex from its offline state.v2 snapshot (read-only, via extension).',
    schema: z.object({}).passthrough(),
    annotations: READ_ONLY,
  },
  {
    name: 'vortex_offline_profiles',
    description: 'List Vortex profiles from the offline state.v2 snapshot (read-only, via extension).',
    schema: z.object({}).passthrough(),
    annotations: READ_ONLY,
  },
  {
    name: 'vortex_offline_mods',
    description: 'List mods from the offline state.v2 snapshot (read-only, via extension).',
    schema: z.object({}).passthrough(),
    annotations: READ_ONLY,
  },
  {
    name: 'vortex_offline_load_order',
    description: 'Read plugin load order from the offline state.v2 snapshot (read-only, via extension).',
    schema: z.object({}).passthrough(),
    annotations: READ_ONLY,
  },
  {
    name: 'vortex_offline_conflicts',
    description: 'Report mod conflicts from the offline state.v2 snapshot (read-only, via extension).',
    schema: z.object({}).passthrough(),
    annotations: READ_ONLY,
  },
  {
    name: 'vortex_offline_duplicates',
    description: 'Find duplicate mods in the offline state.v2 snapshot (read-only, via extension).',
    schema: z.object({}).passthrough(),
    annotations: READ_ONLY,
  },
  {
    name: 'vortex_offline_stale',
    description: 'Find stale mods/downloads in the offline state.v2 snapshot (read-only, via extension).',
    schema: z.object({}).passthrough(),
    annotations: READ_ONLY,
  },
  {
    name: 'vortex_offline_history',
    description: 'Read Vortex activity history from the offline state.v2 snapshot (read-only, via extension).',
    schema: z.object({}).passthrough(),
    annotations: READ_ONLY,
  },
  {
    name: 'vortex_offline_info',
    description: 'Report offline snapshot info (state dir, counts, availability) via the extension (read-only).',
    schema: z.object({}).passthrough(),
    annotations: READ_ONLY,
  },
];

// --- value helpers (bimo state.ts, same semantics) --------------------------

export function asRecord(v: Json): Record<string, Json> | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, Json>)
    : undefined;
}

export function str(v: Json): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

export function num(v: Json): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

export function bool(v: Json): boolean | undefined {
  return typeof v === 'boolean' ? v : undefined;
}

function parseValue(raw: unknown): Json {
  if (typeof raw !== 'string') {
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
      const parts = rest.split('###');
      const modId = parts[0];
      if (!modId) {
        continue;
      }
      const rec =
        byId.get(modId) ??
        ({ id: modId, attrs: {} } as OfflineModRecord & { attrs: Record<string, Json> });
      byId.set(modId, rec);
      const field = parts.slice(1).join('###');
      if (field.startsWith('attributes###')) {
        rec.attrs[field.slice('attributes###'.length)] = val;
      } else if (field === 'state') {
        rec.state = str(val);
      }
    }
    for (const rec of byId.values()) {
      const a = rec.attrs;
      rec.name = str(a['modName']) ?? str(a['name']);
      rec.nexusModId = num(a['modId']);
      rec.version = str(a['modVersion']);
      rec.category = num(a['category']);
      rec.author = str(a['author']);
      rec.source = str(a['source']);
      rec.description = str(a['description']);
      rec.endorsed = str(a['endorsed']);
      rec.collectionSlug = str(a['collectionSlug']);
      rec.variant = str(a['variant']);
      rec.installedAsDependency = bool(a['installedAsDependency']);
      rec.isPrimary = bool(a['isPrimary']);
      rec.fileName = str(a['fileName']);
      rec.fileSize = num(a['fileSize']);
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
    for (const [key, val] of this.scanPrefix('persistent###profiles###')) {
      const rest = key.slice('persistent###profiles###'.length);
      const pid = rest.split('###')[0];
      if (!pid) {
        continue;
      }
      let rec = profiles[pid];
      if (rec === undefined) {
        rec = {};
        profiles[pid] = rec;
      }
      const field = rest.slice(pid.length + 3);
      if (field.startsWith('modState###')) {
        continue; // handled by profileMods
      }
      rec[field] = val;
    }
    return Object.entries(profiles)
      .filter(([_pid, r]) => !gameId || r['gameId'] === gameId)
      .map(([profileId, r]) => ({
        profileId,
        gameId: str(r['gameId']),
        name: str(r['name']),
        lastActivated: num(r['lastActivated']),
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
      const idx = rest.lastIndexOf('###');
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
      if (field === 'enabled') {
        rec.enabled = bool(val);
      } else if (field === 'enabledTime') {
        rec.enabledTime = num(val);
      } else if (field === 'disabledTime') {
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
      const [cid, field] = rest.split('###');
      if (field === 'name' && cid !== undefined) {
        const n = Number(cid);
        if (Number.isFinite(n)) {
          map.set(n, str(val) ?? '');
        }
      }
    }
    return map;
  }

  loadOrder(
    profileId: string,
    deployer?: string,
  ): { kind: 'plugin' | 'file-based'; entries: OfflineLoadOrderEntry[]; key?: string } {
    if (deployer) {
      const key = `persistent###loadOrders###${profileId}###${deployer}`;
      const v = this.getValue(key);
      if (Array.isArray(v)) {
        return { kind: 'file-based', entries: v as OfflineLoadOrderEntry[], key };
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
      return { kind: 'file-based', entries: found[0].entries, key: found[0].key };
    }
    if (deployerKeys[0]) {
      return { kind: 'file-based', entries: [], key: `${prefix}${deployerKeys[0]}` };
    }
    const pluginKey = `persistent###loadOrder###${profileId}`;
    const pv = this.getValue(pluginKey);
    if (Array.isArray(pv)) {
      return { kind: 'plugin', entries: pv as OfflineLoadOrderEntry[], key: pluginKey };
    }
    return { kind: 'file-based', entries: [] };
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
    const prefix = 'persistent###mods###';
    const games = new Set<string>();
    for (const [key] of this.scanPrefix(prefix)) {
      const gid = key.slice(prefix.length).split('###')[0];
      if (gid) {
        games.add(gid);
      }
    }
    return [...games]
      .map((gameId) => ({ gameId, modCount: this.listMods(gameId).length }))
      .sort((a, b) => b.modCount - a.modCount);
  }

  history(limit = 50): { entries: Json[]; total: number } {
    const v = this.getValue('persistent###history###historyStacks###mods');
    if (!Array.isArray(v)) {
      return { entries: [], total: 0 };
    }
    return { entries: v.slice(0, limit), total: v.length };
  }

  userInfo(): Record<string, Json> {
    const out: Record<string, Json> = {};
    for (const [k, v] of this.scanPrefix('persistent###nexus###userInfo###')) {
      out[k.slice('persistent###nexus###userInfo###'.length)] = v;
    }
    return out;
  }
}

// --- operation dispatch (same inputs/outputs as bimo offline.ts) --------------

function getStr(input: Record<string, unknown>, key: string): string | undefined {
  const v = input[key];
  return typeof v === 'string' && v.length ? v : undefined;
}

function getInt(input: Record<string, unknown>, key: string, def: number, max: number): number {
  const v = input[key];
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : def;
  return Math.max(0, Math.min(max, n));
}

function gameIdOf(input: Record<string, unknown>): string {
  const g = getStr(input, 'gameId') ?? getStr(input, 'game');
  if (!g) {
    throw new OfflineError(
      'missing_game',
      'Provide gameId (Vortex slug, e.g. cyberpunk2077). Use vortex_offline_games to list.',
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
    case 'vortex_offline_games': {
      const games = snapshot.listGames();
      return {
        source: 'state.v2 snapshot',
        games: games.map((g) => ({ ...g, activeProfileId: snapshot.activeProfileId(g.gameId) })),
      };
    }
    case 'vortex_offline_profiles': {
      const profiles = snapshot.listProfilesState(getStr(inp, 'gameId'));
      const activeByGame: Record<string, string> = {};
      for (const p of profiles) {
        if (p.gameId) {
          activeByGame[p.gameId] =
            snapshot.activeProfileId(p.gameId) ?? activeByGame[p.gameId] ?? '';
        }
      }
      return {
        source: 'state.v2 snapshot',
        profiles: profiles.map((p) => ({
          ...p,
          active: p.gameId ? activeByGame[p.gameId] === p.profileId : false,
        })),
      };
    }
    case 'vortex_offline_mods': {
      const gameId = gameIdOf(inp);
      const { rows, profileId: pid } = modsFor(snapshot, gameId, getStr(inp, 'profileId'));
      const offset = getInt(inp, 'offset', 0, 100_000);
      const limit = Math.max(1, Math.min(200, getInt(inp, 'limit', 50, 200)));
      return {
        source: 'state.v2 snapshot',
        gameId,
        profileId: pid,
        items: rows.slice(offset, offset + limit),
        total: rows.length,
        enabledCount: rows.filter((r) => r.enabled).length,
        nextOffset: offset + limit < rows.length ? offset + limit : null,
      };
    }
    case 'vortex_offline_load_order': {
      const gameId = gameIdOf(inp);
      const pid = getStr(inp, 'profileId') ?? snapshot.activeProfileId(gameId);
      if (!pid) {
        throw new OfflineError(
          'no_active_profile',
          `No active profile recorded for game "${gameId}".`,
          404,
        );
      }
      const lo = snapshot.loadOrder(pid, getStr(inp, 'deployer'));
      return {
        source: 'state.v2 snapshot',
        gameId,
        profileId: pid,
        kind: lo.kind,
        key: lo.key,
        entries: lo.entries,
        total: lo.entries.length,
      };
    }
    case 'vortex_offline_duplicates': {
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
        source: 'state.v2 snapshot',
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
    case 'vortex_offline_stale': {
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
        const parts = rest.split('###');
        const modId = parts[0];
        if (!modId) {
          continue;
        }
        const field = parts.slice(1).join('###');
        if (field !== 'attributes###newestVersion' && field !== 'attributes###newestFileId') {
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
          newestVersion: field.endsWith('newestVersion')
            ? str(val)
            : num(val) !== undefined
              ? String(num(val))
              : undefined,
          note: field.endsWith('newestFileId')
            ? 'newer Nexus file known (fileId mismatch)'
            : 'newer Nexus version recorded in DB',
        });
      }
      return {
        source: 'state.v2 snapshot',
        gameId,
        candidates: stale,
        totalCandidates: stale.length,
      };
    }
    case 'vortex_offline_conflicts': {
      const gameId = gameIdOf(inp);
      const { rows, profileId: pid } = modsFor(snapshot, gameId, getStr(inp, 'profileId'));
      // Vortex does not persist resolved conflicts; report the candidates
      // most likely to need a check (same limitation note as upstream).
      const candidates = rows.filter(
        (r) =>
          r.enabled &&
          (r.isPrimary === false || (r as Record<string, unknown>)['variant'] !== undefined),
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
        source: 'state.v2 snapshot',
        gameId,
        profileId: pid,
        note: 'Vortex stores no resolved conflict graph (all mod rules are empty in this database). The following are the enabled mods most likely to need a conflict check via the Nexus API or the Plugins tab.',
        enabledDependencyOrVariantMods: candidates,
        loadOrderNames: names.slice(0, 200),
        loadOrderTotal: names.length,
      };
    }
    case 'vortex_offline_history': {
      const limit = Math.max(1, Math.min(200, getInt(inp, 'limit', 50, 200)));
      return { source: 'state.v2 snapshot', ...snapshot.history(limit) };
    }
    case 'vortex_offline_info': {
      const gameId = gameIdOf(inp);
      const acct = snapshot.userInfo();
      return {
        source: 'state.v2 snapshot',
        ...snapshot.gamePaths(gameId),
        account: {
          name: str(acct['name']),
          userId:
            num(acct['userId']) ??
            (typeof acct['userId'] === 'string' ? acct['userId'] : undefined),
          isPremium: bool(acct['isPremium']),
          isSupporter: bool(acct['isSupporter']),
        },
      };
    }
    default:
      throw new OfflineError(
        'unknown_operation',
        `Unknown offline operation: ${String(operation)}`,
        400,
      );
  }
}

// --- state dir discovery ------------------------------------------------------

export function defaultStateDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (env.VORTEX_STATE_DIR) {
    return env.VORTEX_STATE_DIR;
  }
  if (platform === 'win32') {
    const appData = env.APPDATA || path.join(homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'Vortex', 'state.v2');
  }
  if (platform === 'darwin') {
    return path.join(homedir(), 'Library', 'Application Support', 'Vortex', 'state.v2');
  }
  const configHome = env.XDG_CONFIG_HOME || path.join(homedir(), '.config');
  return path.join(configHome, 'Vortex', 'state.v2');
}

// --- tolerant snapshot copy ---------------------------------------------------

function isLockedCode(code: string | undefined): boolean {
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES';
}

function errnoCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Copies one source entry (file or directory) to the snapshot temp dir. */
export type FileCopier = (src: string, dest: string, isDirectory: boolean) => Promise<void>;

export interface SnapshotCopyOptions {
  /** Per-entry copier (test seam); defaults to copyFile / recursive cp. */
  copier?: FileCopier;
  /** Attempts per locked file before giving up (default 8). */
  retries?: number;
  /** Delay between locked-copy attempts in ms (default 250). */
  retryDelayMs?: number;
  /** Sleep implementation (test seam; default setTimeout). */
  sleep?: (ms: number) => Promise<void>;
  /** Parent dir for the temp snapshot (default os.tmpdir()). */
  tmpParent?: string;
}

export interface SnapshotCopyResult {
  /** Temp snapshot directory; caller must discard it after reading. */
  dir: string;
  /** Entry names copied successfully (LOCK excluded). */
  copied: string[];
  /** `.log` files skipped because a running Vortex held them locked. */
  skippedLockedLogs: string[];
  /** True when the LevelDB LOCK file was present and skipped. */
  skippedLock: boolean;
}

async function defaultCopier(src: string, dest: string, isDirectory: boolean): Promise<void> {
  if (isDirectory) {
    await cp(src, dest, { recursive: true, dereference: false });
  } else {
    await copyFile(src, dest);
  }
}

const LIVE_TOOLS_HINT =
  'Offline reads work best with Vortex closed; while Vortex is running, use the live vortex_* tools (e.g. vortex_list_mods, vortex_list_profiles).';

/**
 * HARD RULE (learned upstream the hard way): never open() the live
 * directory. Even a read-oriented open triggers WAL recovery and rewrites
 * CURRENT/MANIFEST/LOG. Always snapshot-copy to a temp dir first, open the
 * copy, discard it.
 *
 * Tolerance: the LOCK file is always skipped. Locked files (EBUSY/EPERM/
 * EACCES, typical while Vortex runs on Windows) are retried; a locked
 * `.log` (active WAL) is then skipped so the snapshot reflects the last
 * flushed SSTable state (slightly stale, still consistent). Any other
 * essential file still locked after retries fails the whole snapshot with
 * a clear `state_unavailable` error pointing at the live tools.
 */
export async function snapshotCopy(
  sourceDir: string,
  options: SnapshotCopyOptions = {},
): Promise<SnapshotCopyResult> {
  const copier = options.copier ?? defaultCopier;
  const retries = Math.max(1, options.retries ?? 8);
  const retryDelayMs = options.retryDelayMs ?? 250;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let tmp: string | undefined;
  try {
    await access(sourceDir, fsConstants.R_OK);
    tmp = await mkdtemp(path.join(options.tmpParent ?? tmpdir(), 'vortex-state-'));
    const copied: string[] = [];
    const skippedLockedLogs: string[] = [];
    let skippedLock = false;
    const entries = await readdir(sourceDir, { withFileTypes: true });
    for (const entry of entries) {
      // Skip the LOCK file: LevelDB's own lock on the copy would otherwise
      // block our open of the copy.
      if (entry.name === 'LOCK') {
        skippedLock = true;
        continue;
      }
      const src = path.join(sourceDir, entry.name);
      const dest = path.join(tmp, entry.name);
      const isDirectory = entry.isDirectory();
      let lastErr: unknown;
      let copiedOk = false;
      for (let attempt = 0; attempt < retries; attempt += 1) {
        try {
          await copier(src, dest, isDirectory);
          copiedOk = true;
          break;
        } catch (err) {
          lastErr = err;
          if (!isLockedCode(errnoCode(err))) {
            throw err;
          }
          if (attempt < retries - 1) {
            await sleep(retryDelayMs);
          }
        }
      }
      if (copiedOk) {
        copied.push(entry.name);
        continue;
      }
      const code = errnoCode(lastErr);
      if (entry.name.endsWith('.log') && isLockedCode(code)) {
        // Active WAL held by a running Vortex: skip it; the snapshot then
        // reflects the last flushed SSTable state.
        skippedLockedLogs.push(entry.name);
        continue;
      }
      throw new OfflineError(
        'state_unavailable',
        `Could not snapshot Vortex state at ${sourceDir}: essential file "${entry.name}" is locked (${code ?? 'unknown error'}) after ${retries} retries. ` +
          `A running Vortex process is likely holding its state.v2 lock. Close Vortex and retry, or use the live vortex_* tools while it runs.`,
        503,
      );
    }
    return { dir: tmp, copied, skippedLockedLogs, skippedLock };
  } catch (err) {
    if (tmp) {
      await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    }
    if (err instanceof OfflineError) {
      throw err;
    }
    throw new OfflineError(
      'state_unavailable',
      `Could not snapshot Vortex state at ${sourceDir} (${errorText(err)}). Is Vortex installed and is the path readable? Set VORTEX_STATE_DIR to override the location. ${LIVE_TOOLS_HINT}`,
      503,
    );
  }
}

// --- live LevelDB snapshot loading (lazy classic-level) -----------------------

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
 * hands back: `exports.ClassicLevel` may surface as a named export, on
 * `.default`, or as the whole `module.exports` on `.default`, depending on
 * whether the runtime's CJS-to-ESM interop detected the named export.
 */
export function classicLevelFromModule(mod: unknown): ClassicLevelCtor | undefined {
  if (mod === null || typeof mod !== 'object') {
    return undefined;
  }
  const m = mod as { ClassicLevel?: unknown; default?: unknown };
  if (typeof m.ClassicLevel === 'function') {
    return m.ClassicLevel as ClassicLevelCtor;
  }
  if (typeof m.default === 'function') {
    return m.default as ClassicLevelCtor;
  }
  if (m.default !== null && typeof m.default === 'object') {
    const inner = (m.default as { ClassicLevel?: unknown }).ClassicLevel;
    if (typeof inner === 'function') {
      return inner as ClassicLevelCtor;
    }
  }
  return undefined;
}

async function loadClassicLevel(): Promise<ClassicLevelCtor> {
  // Lazy, optional at runtime: a missing package or a native (N-API)
  // mismatch must surface as a clear tool error, not fail server startup.
  // The facade declares classic-level as a normal dependency, so plain
  // dynamic import (Node module resolution) is the only candidate needed.
  let mod: unknown;
  try {
    mod = await import('classic-level');
  } catch {
    mod = undefined;
  }
  const ctor = classicLevelFromModule(mod);
  if (ctor) {
    return ctor;
  }
  const versions = process.versions;
  const runtime =
    `${process.platform}-${process.arch} node=${versions.node ?? '?'} ` +
    `napi=${versions.napi ?? '?'} modules=${versions.modules ?? '?'}`;
  throw new OfflineError(
    'offline_unavailable',
    `classic-level is not available in this runtime, so the local state.v2 snapshot cannot be read. ` +
      `Runtime: ${runtime}. Reinstall the facade dependencies (npm install in packages/facade). ${LIVE_TOOLS_HINT}`,
    503,
  );
}

/** Loads the full state.v2 snapshot into parsed entries (copy-then-open). */
export async function loadLiveSnapshot(
  stateDir: string = defaultStateDir(),
  copyOptions?: SnapshotCopyOptions,
): Promise<OfflineSnapshot> {
  const copy = await snapshotCopy(stateDir, copyOptions);
  let db: ClassicLevelLike | undefined;
  try {
    const ClassicLevel = await loadClassicLevel();
    // Open the disposable copy for reading only: iterate every key, never
    // write. The live directory is never opened directly.
    db = new ClassicLevel(copy.dir, { keyEncoding: 'utf8', valueEncoding: 'utf8' });
    await db.open();
    const raw: Record<string, string> = {};
    for await (const [key, value] of db.iterator({})) {
      raw[key] = value;
    }
    return new OfflineSnapshot(parseSnapshotEntries(raw));
  } catch (err) {
    if (err instanceof OfflineError) {
      throw err;
    }
    throw new OfflineError(
      'state_unavailable',
      `Could not read the snapshot copy of Vortex state at ${stateDir} (${errorText(err)}). ` +
        `The copy may be inconsistent while Vortex holds the state.v2 lock; close Vortex and retry. ${LIVE_TOOLS_HINT}`,
      503,
    );
  } finally {
    try {
      await db?.close();
    } catch {
      // already closed
    }
    await rm(copy.dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Loads a snapshot (optionally via an injected loader) and runs one op. */
export type LoadSnapshotFn = (stateDir: string) => Promise<OfflineSnapshot>;

export interface OfflineExecutorOptions {
  env?: NodeJS.ProcessEnv;
  stateDir?: string;
  loadSnapshot?: LoadSnapshotFn;
}

/** MCP-tool entry point: load the local snapshot, then run the pure parser. */
export async function executeOfflineFromDisk(
  operation: OfflineOp,
  input: unknown,
  options: OfflineExecutorOptions = {},
): Promise<unknown> {
  const stateDir = options.stateDir ?? defaultStateDir(options.env ?? process.env);
  const snapshot = options.loadSnapshot
    ? await options.loadSnapshot(stateDir)
    : await loadLiveSnapshot(stateDir);
  return executeOfflineOp(snapshot, operation, input);
}
