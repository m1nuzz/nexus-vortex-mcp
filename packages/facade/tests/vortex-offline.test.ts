import { existsSync } from 'node:fs';
import { copyFile, cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createFacade, listToolDefinitions, toolCounts } from '../src/server.js';
import {
  OFFLINE_TOOLS,
  OfflineError,
  OfflineSnapshot,
  classicLevelFromModule,
  defaultStateDir,
  executeOfflineFromDisk,
  executeOfflineOp,
  offlineOps,
  parseSnapshotEntries,
  snapshotCopy,
  type FileCopier,
  type OfflineOp,
} from '../src/vortex-offline.js';
import { VORTEX_TOOLS } from '../src/vortex-proxy.js';

// Synthetic state.v2 fixture: raw LevelDB string values exactly as Vortex's
// flattened-redux store writes them (`###` nested paths, JSON-encoded
// leaves). No real user profile is read by these tests.
const J = (v: unknown): string => JSON.stringify(v);

const FIXTURE: Record<string, string> = {
  // cyberpunk2077: cp1 (Neon Overhaul, nexus 9001, cat 7, stale candidate),
  // cp2 (same Nexus id 9001 -> duplicate), cp3 (framework, primary=false)
  'persistent###mods###cyberpunk2077###cp1###state': J('installed'),
  'persistent###mods###cyberpunk2077###cp1###attributes###modName': J('Neon Overhaul'),
  'persistent###mods###cyberpunk2077###cp1###attributes###modId': J(9001),
  'persistent###mods###cyberpunk2077###cp1###attributes###modVersion': J('3.2'),
  'persistent###mods###cyberpunk2077###cp1###attributes###category': J(7),
  'persistent###mods###cyberpunk2077###cp1###attributes###author': J('Rin'),
  'persistent###mods###cyberpunk2077###cp1###attributes###newestVersion': J('3.3'),
  'persistent###mods###cyberpunk2077###cp2###state': J('installed'),
  'persistent###mods###cyberpunk2077###cp2###attributes###modName': J('Neon Overhaul (old)'),
  'persistent###mods###cyberpunk2077###cp2###attributes###modId': J(9001),
  'persistent###mods###cyberpunk2077###cp2###attributes###modVersion': J('3.1'),
  'persistent###mods###cyberpunk2077###cp3###state': J('installed'),
  'persistent###mods###cyberpunk2077###cp3###attributes###modName': J('Shared Framework'),
  'persistent###mods###cyberpunk2077###cp3###attributes###modId': J(9003),
  'persistent###mods###cyberpunk2077###cp3###attributes###isPrimary': J(false),
  'persistent###mods###cyberpunk2077###cp3###attributes###variant': J('legacy'),
  // witcher3: one mod, no active profile recorded
  'persistent###mods###witcher3###w1###state': J('installed'),
  'persistent###mods###witcher3###w1###attributes###modName': J('Witch Mod'),
  // profiles: profA active for cyberpunk2077 (cp1+cp3 enabled), profB inactive
  'persistent###profiles###profA###id': J('profA'),
  'persistent###profiles###profA###name': J('Main'),
  'persistent###profiles###profA###gameId': J('cyberpunk2077'),
  'persistent###profiles###profA###lastActivated': J(200),
  'persistent###profiles###profA###modState###cp1###enabled': J(true),
  'persistent###profiles###profA###modState###cp1###enabledTime': J(9),
  'persistent###profiles###profA###modState###cp3###enabled': J(true),
  'persistent###profiles###profB###id': J('profB'),
  'persistent###profiles###profB###name': J('Experiments'),
  'persistent###profiles###profB###gameId': J('cyberpunk2077'),
  'persistent###profiles###profB###lastActivated': J(80),
  'settings###profiles###lastActiveProfile###cyberpunk2077': J('profA'),
  // categories
  'persistent###categories###cyberpunk2077###7###name': J('Visuals'),
  // load orders: profA file-based (Vortex deployer) + plugin order for profB
  'persistent###loadOrders###profA###Vortex': J([
    { id: 'l1', name: 'shared.esp', enabled: true },
    { id: 'l2', name: 'neon.esp', enabled: true },
  ]),
  'persistent###loadOrder###profB': J([{ id: 'l3', name: 'base.esm', enabled: true }]),
  // game info
  'settings###gameMode###discovered###cyberpunk2077###path': J('D:/Games/Cyberpunk 2077'),
  'settings###gameMode###discovered###cyberpunk2077###store': J('gog'),
  'settings###mods###installPath###cyberpunk2077': J('D:/staging/cp'),
  'persistent###gameMode###versions###cyberpunk2077': J('2.12'),
  'persistent###deployment###deploymentCounter###cyberpunk2077': J(11),
  'persistent###deployment###needToDeploy###cyberpunk2077': J(true),
  // account summary (persistent only)
  'persistent###nexus###userInfo###name': J('ada'),
  'persistent###nexus###userInfo###userId': J(77),
  'persistent###nexus###userInfo###isPremium': J(false),
  'persistent###nexus###userInfo###isSupporter': J(true),
  // history
  'persistent###history###historyStacks###mods': J([{ step: 1 }, { step: 2 }, { step: 3 }]),
};

function snapshot(): OfflineSnapshot {
  return new OfflineSnapshot(parseSnapshotEntries(FIXTURE));
}

function run(op: OfflineOp, input: unknown = {}): Record<string, unknown> {
  return executeOfflineOp(snapshot(), op, input) as Record<string, unknown>;
}

function lockedError(): Error & { code: string } {
  return Object.assign(new Error('file is locked (simulated)'), { code: 'EBUSY' });
}

const realCopier: FileCopier = async (src, dest, isDirectory) => {
  if (isDirectory) {
    await cp(src, dest, { recursive: true, dereference: false });
  } else {
    await copyFile(src, dest);
  }
};

const noSleep = async (): Promise<void> => undefined;

describe('offline parser (synthetic fixture)', () => {
  it('parseSnapshotEntries JSON-decodes leaves and keeps raw strings raw', () => {
    const entries = parseSnapshotEntries({ a: J({ x: 1 }), b: 'plain', c: J(3) });
    expect(entries.get('a')).toEqual({ x: 1 });
    expect(entries.get('b')).toBe('plain');
    expect(entries.get('c')).toBe(3);
  });

  it('vortex_offline_games lists games with counts and active profiles', () => {
    const result = run('vortex_offline_games');
    expect(result['source']).toBe('state.v2 snapshot');
    const games = result['games'] as Array<Record<string, unknown>>;
    expect(games[0]).toMatchObject({ gameId: 'cyberpunk2077', modCount: 3, activeProfileId: 'profA' });
    expect(games[1]).toMatchObject({ gameId: 'witcher3', modCount: 1 });
    expect(games[1]?.['activeProfileId']).toBeUndefined();
  });

  it('vortex_offline_profiles marks the active profile and hides modState', () => {
    const result = run('vortex_offline_profiles', { gameId: 'cyberpunk2077' });
    const profiles = result['profiles'] as Array<Record<string, unknown>>;
    expect(profiles).toHaveLength(2);
    expect(profiles.find((p) => p['profileId'] === 'profA')).toMatchObject({
      name: 'Main',
      active: true,
    });
    expect(profiles.find((p) => p['profileId'] === 'profB')).toMatchObject({ active: false });
    expect(JSON.stringify(result)).not.toContain('modState');
  });

  it('vortex_offline_mods joins profile enabled-state and category names', () => {
    const result = run('vortex_offline_mods', { gameId: 'cyberpunk2077' });
    expect(result['profileId']).toBe('profA');
    expect(result['total']).toBe(3);
    expect(result['enabledCount']).toBe(2);
    const items = result['items'] as Array<Record<string, unknown>>;
    expect(items.find((m) => m['modId'] === 'cp1')).toMatchObject({
      name: 'Neon Overhaul',
      nexusModId: 9001,
      version: '3.2',
      category: 'Visuals',
      author: 'Rin',
      enabled: true,
    });
    expect(items.find((m) => m['modId'] === 'cp2')?.['enabled']).toBe(false);
    expect(items.find((m) => m['modId'] === 'cp3')?.['enabled']).toBe(true);
  });

  it('vortex_offline_mods honors an explicit profile and pagination', () => {
    const alt = run('vortex_offline_mods', { gameId: 'cyberpunk2077', profileId: 'profB' });
    expect(alt['enabledCount']).toBe(0);
    const page = run('vortex_offline_mods', { gameId: 'cyberpunk2077', offset: 2, limit: 1 });
    expect(page['items']).toHaveLength(1);
    expect(page['nextOffset']).toBeNull();
    const first = run('vortex_offline_mods', { gameId: 'cyberpunk2077', offset: 0, limit: 2 });
    expect(first['nextOffset']).toBe(2);
  });

  it('requires gameId for game-scoped operations (missing_game)', () => {
    expect(() => run('vortex_offline_mods', {})).toThrowError(
      expect.objectContaining({ code: 'missing_game', status: 400 }),
    );
    expect(() => run('vortex_offline_info', {})).toThrowError(/Provide gameId/);
    // `game` alias is accepted, mirroring the extension behavior.
    expect(run('vortex_offline_mods', { game: 'cyberpunk2077' })['total']).toBe(3);
  });

  it('vortex_offline_load_order returns the file-based order by default', () => {
    const result = run('vortex_offline_load_order', { gameId: 'cyberpunk2077' });
    expect(result['kind']).toBe('file-based');
    expect(result['profileId']).toBe('profA');
    const entries = result['entries'] as Array<Record<string, unknown>>;
    expect(entries.map((e) => e['name'])).toEqual(['shared.esp', 'neon.esp']);
  });

  it('vortex_offline_load_order falls back to plugin order per profile', () => {
    const result = run('vortex_offline_load_order', { gameId: 'cyberpunk2077', profileId: 'profB' });
    expect(result['kind']).toBe('plugin');
    expect(result['total']).toBe(1);
  });

  it('vortex_offline_load_order errors when no active profile is recorded', () => {
    expect(() => run('vortex_offline_load_order', { gameId: 'witcher3' })).toThrowError(
      expect.objectContaining({ code: 'no_active_profile', status: 404 }),
    );
  });

  it('vortex_offline_duplicates groups by Nexus id', () => {
    const result = run('vortex_offline_duplicates', { gameId: 'cyberpunk2077' });
    const dups = result['duplicateNexusMods'] as Array<Record<string, unknown>>;
    expect(dups).toHaveLength(1);
    expect(dups[0]?.['nexusModId']).toBe(9001);
    const first = dups[0] as Record<string, unknown>;
    expect((first['installs'] as unknown[]).length).toBe(2);
  });

  it('vortex_offline_stale reports recorded newestVersion candidates', () => {
    const result = run('vortex_offline_stale', { gameId: 'cyberpunk2077' });
    const candidates = result['candidates'] as Array<Record<string, unknown>>;
    expect(result['totalCandidates']).toBe(1);
    expect(candidates[0]).toMatchObject({
      modId: 'cp1',
      installedVersion: '3.2',
      newestVersion: '3.3',
    });
  });

  it('vortex_offline_conflicts surfaces enabled dependency/variant mods', () => {
    const result = run('vortex_offline_conflicts', { gameId: 'cyberpunk2077' });
    const candidates = result['enabledDependencyOrVariantMods'] as Array<Record<string, unknown>>;
    expect(candidates.map((c) => c['modId'])).toEqual(['cp3']);
    expect(result['loadOrderTotal']).toBe(2);
  });

  it('vortex_offline_history respects the limit and reports the total', () => {
    const result = run('vortex_offline_history', { limit: 2 });
    expect(result['total']).toBe(3);
    expect(result['entries']).toHaveLength(2);
  });

  it('vortex_offline_info returns paths plus the sanitized account summary', () => {
    const result = run('vortex_offline_info', { gameId: 'cyberpunk2077' });
    expect(result).toMatchObject({
      path: 'D:/Games/Cyberpunk 2077',
      store: 'gog',
      installPath: 'D:/staging/cp',
      gameVersion: '2.12',
      deployCounter: 11,
      needToDeploy: true,
      account: { name: 'ada', userId: 77, isPremium: false, isSupporter: true },
    });
  });

  it('rejects unknown operations', () => {
    expect(() => executeOfflineOp(snapshot(), 'vortex_offline_nope' as OfflineOp, {})).toThrowError(
      expect.objectContaining({ code: 'unknown_operation' }),
    );
  });
});

describe('defaultStateDir', () => {
  it('honors VORTEX_STATE_DIR first', () => {
    expect(defaultStateDir({ VORTEX_STATE_DIR: 'X:/custom/state.v2' }, 'win32')).toBe(
      'X:/custom/state.v2',
    );
  });

  it('resolves the Windows Vortex userData location', () => {
    const dir = defaultStateDir({ APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }, 'win32');
    expect(dir).toContain('Vortex');
    expect(dir).toContain('state.v2');
    expect(dir.startsWith('C:\\Users\\u\\AppData\\Roaming')).toBe(true);
  });

  it('resolves darwin and linux locations', () => {
    expect(defaultStateDir({}, 'darwin').endsWith(path.join('Vortex', 'state.v2'))).toBe(true);
    expect(defaultStateDir({ XDG_CONFIG_HOME: '/xdg' }, 'linux')).toBe(
      path.join('/xdg', 'Vortex', 'state.v2'),
    );
  });
});

describe('snapshotCopy (tolerant temp-dir copy)', () => {
  let srcDir: string;
  const copyDirs: string[] = [];

  beforeAll(async () => {
    srcDir = await mkdtemp(path.join(tmpdir(), 'vortex-offline-src-'));
    await writeFile(path.join(srcDir, 'CURRENT'), 'MANIFEST-000001\n');
    await writeFile(path.join(srcDir, 'MANIFEST-000001'), 'manifest-bytes');
    await writeFile(path.join(srcDir, '000003.log'), 'wal-bytes');
    await writeFile(path.join(srcDir, '000005.ldb'), 'table-bytes');
    await writeFile(path.join(srcDir, 'LOCK'), '');
    await mkdir(path.join(srcDir, 'data'));
    await writeFile(path.join(srcDir, 'data', 'nested.txt'), 'nested');
  });

  afterAll(async () => {
    await rm(srcDir, { recursive: true, force: true }).catch(() => undefined);
  });

  afterEach(async () => {
    for (const dir of copyDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('copies every entry except LOCK into a fresh temp dir', async () => {
    const result = await snapshotCopy(srcDir, { sleep: noSleep });
    copyDirs.push(result.dir);
    expect(result.skippedLock).toBe(true);
    expect(result.skippedLockedLogs).toEqual([]);
    expect(result.copied).toEqual(
      expect.arrayContaining(['CURRENT', 'MANIFEST-000001', '000003.log', '000005.ldb', 'data']),
    );
    expect(existsSync(path.join(result.dir, 'LOCK'))).toBe(false);
    expect(existsSync(path.join(result.dir, '000003.log'))).toBe(true);
    expect(existsSync(path.join(result.dir, 'data', 'nested.txt'))).toBe(true);
  });

  it('skips a locked .log (simulated EBUSY) and still succeeds', async () => {
    const copier: FileCopier = async (src, dest, isDirectory) => {
      if (src.endsWith('.log')) throw lockedError();
      await realCopier(src, dest, isDirectory);
    };
    const result = await snapshotCopy(srcDir, { copier, retries: 3, sleep: noSleep });
    copyDirs.push(result.dir);
    expect(result.skippedLockedLogs).toEqual(['000003.log']);
    expect(result.copied).toContain('MANIFEST-000001');
    expect(existsSync(path.join(result.dir, '000003.log'))).toBe(false);
    expect(existsSync(path.join(result.dir, 'MANIFEST-000001'))).toBe(true);
  });

  it('retries a transiently locked file until the copy succeeds', async () => {
    let attempts = 0;
    const copier: FileCopier = async (src, dest, isDirectory) => {
      if (src.endsWith('CURRENT')) {
        attempts += 1;
        if (attempts < 3) throw lockedError();
      }
      await realCopier(src, dest, isDirectory);
    };
    const result = await snapshotCopy(srcDir, { copier, retries: 8, sleep: noSleep });
    copyDirs.push(result.dir);
    expect(attempts).toBe(3);
    expect(result.copied).toContain('CURRENT');
  });

  it('fails clearly when an essential file stays locked (simulated EBUSY on MANIFEST)', async () => {
    const copier: FileCopier = async (src, dest, isDirectory) => {
      if (src.endsWith('MANIFEST-000001')) throw lockedError();
      await realCopier(src, dest, isDirectory);
    };
    const err = await snapshotCopy(srcDir, { copier, retries: 3, sleep: noSleep }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(OfflineError);
    expect(err).toMatchObject({ code: 'state_unavailable', status: 503 });
    expect((err as Error).message).toContain('essential file "MANIFEST-000001" is locked');
    expect((err as Error).message).toContain('live vortex_* tools');
  });

  it('throws state_unavailable for a missing source dir', async () => {
    const missing = path.join(tmpdir(), 'vortex-offline-definitely-missing-state');
    await expect(snapshotCopy(missing)).rejects.toMatchObject({
      code: 'state_unavailable',
      status: 503,
    });
    await expect(snapshotCopy(missing)).rejects.toThrowError(missing);
  });
});

describe('classicLevelFromModule', () => {
  function FakeClassicLevel(): void {
    // stand-in constructor for interop shape tests
  }

  it('normalizes CJS/ESM interop shapes', () => {
    expect(classicLevelFromModule({ ClassicLevel: FakeClassicLevel })).toBe(FakeClassicLevel);
    expect(classicLevelFromModule({ default: { ClassicLevel: FakeClassicLevel } })).toBe(
      FakeClassicLevel,
    );
    expect(classicLevelFromModule({ default: FakeClassicLevel })).toBe(FakeClassicLevel);
    expect(classicLevelFromModule({})).toBeUndefined();
    expect(classicLevelFromModule(undefined)).toBeUndefined();
    expect(classicLevelFromModule(null)).toBeUndefined();
  });
});

describe('offline registration parity', () => {
  const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

  it('registers 9 local offline defs (not in VORTEX_TOOLS) with readOnly annotations', () => {
    expect(OFFLINE_TOOLS.map((d) => d.name)).toEqual(offlineOps);
    expect(VORTEX_TOOLS).toHaveLength(8);
    expect(VORTEX_TOOLS.some((d) => d.name.startsWith('vortex_offline_'))).toBe(false);
    for (const def of OFFLINE_TOOLS) {
      expect(def.annotations, def.name).toEqual(READ_ONLY);
    }
  });

  it('appears in listToolDefinitions() as vortex-offline kind; toolCounts() totals 157', () => {
    const defs = listToolDefinitions();
    const offline = defs.filter((d) => d.kind === 'vortex-offline');
    expect(offline.map((d) => d.name)).toEqual(offlineOps);
    for (const def of offline) {
      expect(def.annotations.readOnlyHint, def.name).toBe(true);
      expect(def.annotations.destructiveHint, def.name).toBe(false);
    }
    const counts = toolCounts();
    expect(counts['vortex-proxy']).toBe(8);
    expect(counts['vortex-offline']).toBe(9);
    expect(counts.total).toBe(157);
    expect(defs).toHaveLength(157);
  });

  it('passthrough schemas keep unknown args intact (and accept {})', () => {
    const args = { gameId: 'cyberpunk2077', limit: 5, flag: false, ratio: 1.5, tags: ['a', 'b'], nested: { x: 1 } };
    for (const def of OFFLINE_TOOLS) {
      expect(def.schema.parse(args), def.name).toEqual(args);
      expect(def.schema.parse({}), def.name).toEqual({});
    }
  });
});

describe('offline tools via facade callTool (local, no network)', () => {
  const throwingFetch = (async () => { throw new TypeError('network must not be used (simulated)'); }) as never;

  function localFacade() {
    return createFacade({
      fetchFn: throwingFetch,
      env: {} as NodeJS.ProcessEnv,
      offlineLoadSnapshot: async () => snapshot(),
    });
  }

  it('serves vortex_offline_games locally from the injected snapshot', async () => {
    const r = await localFacade().callTool('vortex_offline_games', {});
    expect(r.isError).toBe(false);
    const parsed = JSON.parse(r.text) as { games: Array<Record<string, unknown>> };
    expect(parsed.games[0]).toMatchObject({ gameId: 'cyberpunk2077', modCount: 3, activeProfileId: 'profA' });
  });

  it('serves vortex_offline_mods with gameId and rejects a missing gameId', async () => {
    const facade = localFacade();
    const ok = await facade.callTool('vortex_offline_mods', { gameId: 'cyberpunk2077' });
    expect(ok.isError).toBe(false);
    expect(JSON.parse(ok.text)).toMatchObject({ total: 3, enabledCount: 2 });
    const bad = await facade.callTool('vortex_offline_mods', {});
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain('Provide gameId');
  });

  it('accepts omitted args for game-free ops', async () => {
    const r = await localFacade().callTool('vortex_offline_history', undefined);
    expect(r.isError).toBe(false);
    expect(JSON.parse(r.text)).toMatchObject({ total: 3 });
  });

  it('returns a clear error when the state dir is missing', async () => {
    const missing = path.join(tmpdir(), 'vortex-offline-missing-via-facade');
    const facade = createFacade({
      fetchFn: throwingFetch,
      env: {} as NodeJS.ProcessEnv,
      offlineStateDir: missing,
    });
    const r = await facade.callTool('vortex_offline_games', {});
    expect(r.isError).toBe(true);
    expect(r.text).toContain('Could not snapshot Vortex state at');
    expect(r.text).toContain(missing);
    expect(r.text).toContain('live vortex_* tools');
  });
});

describe('live LevelDB round-trip (classic-level, synthetic dir only)', () => {
  let available = false;
  let liveDir: string | undefined;

  beforeAll(async () => {
    try {
      const { ClassicLevel } = await import('classic-level');
      liveDir = await mkdtemp(path.join(tmpdir(), 'vortex-offline-live-'));
      const db = new ClassicLevel(liveDir, { keyEncoding: 'utf8', valueEncoding: 'utf8' });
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

  it('reads a synthetic state.v2 through snapshot-copy + LevelDB', async () => {
    if (!available || !liveDir) {
      // classic-level prebuild unavailable in this runtime: the pure-parser
      // tests above still cover the parsing logic.
      return;
    }
    const games = (await executeOfflineFromDisk('vortex_offline_games', {}, {
      stateDir: liveDir,
    })) as { games: Array<Record<string, unknown>> };
    expect(games.games[0]).toMatchObject({
      gameId: 'cyberpunk2077',
      modCount: 3,
      activeProfileId: 'profA',
    });
    const mods = (await executeOfflineFromDisk('vortex_offline_mods', { gameId: 'cyberpunk2077' }, {
      stateDir: liveDir,
    })) as { enabledCount: number };
    expect(mods.enabledCount).toBe(2);
  }, 30_000);
});
