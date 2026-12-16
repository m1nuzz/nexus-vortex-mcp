import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { listToolDefinitions, toolCounts } from '../src/server.js';

const here = dirname(fileURLToPath(import.meta.url));
interface ManifestTool {
  name: string;
  annotations?: Record<string, unknown>;
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const manifest = JSON.parse(readFileSync(join(here, 'fixtures', 'talya-manifest.json'), 'utf8')) as ManifestTool[];

describe('registry parity vs Talya manifest', () => {
  const defs = listToolDefinitions();
  const nexusDefs = defs.filter((d) => d.kind !== 'vortex-proxy' && d.kind !== 'vortex-offline');

  it('registers exactly the 140 manifest Nexus tools, in order', () => {
    expect(manifest.length).toBe(140);
    expect(nexusDefs.map((d) => d.name)).toEqual(manifest.map((t) => t.name));
  });

  it('matches manifest annotations (title + hints) for every tool', () => {
    const byName = new Map(defs.map((d) => [d.name, d]));
    for (const tool of manifest) {
      const def = byName.get(tool.name);
      expect(def, tool.name).toBeDefined();
      const want = tool.annotations ?? {};
      const got = def?.annotations ?? {};
      expect(got.title, `${tool.name} title`).toBe(want.title);
      expect(got.readOnlyHint, `${tool.name} readOnlyHint`).toBe(want.readOnlyHint);
      expect(got.destructiveHint, `${tool.name} destructiveHint`).toBe(want.destructiveHint);
      expect(got.idempotentHint, `${tool.name} idempotentHint`).toBe(want.idempotentHint);
      expect(got.openWorldHint, `${tool.name} openWorldHint`).toBe(want.openWorldHint);
    }
  });

  it('adds vortex proxy + local offline tools on top (8 proxy + 9 offline + 157 total)', () => {
    const counts = toolCounts();
    expect(counts['vortex-proxy']).toBe(8);
    expect(counts['vortex-offline']).toBe(9);
    expect(counts.total).toBe(157);
    expect(counts.total).toBe(140 + 8 + 9);
    const kinds = new Set(nexusDefs.map((d) => d.kind));
    for (const k of ['hand', 'rest', 'graphql', 'graphqlInline']) {
      expect(kinds.has(k), k).toBe(true);
    }
    expect(kinds.has('pending')).toBe(false);
  });

  it('registers exactly the 8 vortex proxy tools and the 9 local offline tools, in order', () => {
    const vortex = defs.filter((d) => d.kind === 'vortex-proxy');
    expect(vortex.map((d) => d.name)).toEqual([
      'vortex_status',
      'vortex_list_profiles',
      'vortex_list_mods',
      'vortex_list_load_order',
      'vortex_list_file_conflicts',
      'vortex_list_mod_rules',
      'vortex_set_enabled',
      'vortex_deploy',
    ]);
    const offline = defs.filter((d) => d.kind === 'vortex-offline');
    expect(offline.map((d) => d.name)).toEqual([
      'vortex_offline_games',
      'vortex_offline_profiles',
      'vortex_offline_mods',
      'vortex_offline_load_order',
      'vortex_offline_conflicts',
      'vortex_offline_duplicates',
      'vortex_offline_stale',
      'vortex_offline_history',
      'vortex_offline_info',
    ]);
    for (const def of offline) {
      expect(def.annotations.readOnlyHint, def.name).toBe(true);
      expect(def.annotations.destructiveHint, def.name).toBe(false);
      expect(def.annotations.idempotentHint, def.name).toBe(true);
      expect(def.annotations.openWorldHint, def.name).toBe(false);
    }
  });
});
