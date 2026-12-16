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
  const nexusDefs = defs.filter((d) => d.kind !== 'vortex-proxy');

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

  it('adds vortex proxy tools on top', () => {
    const counts = toolCounts();
    expect(counts.total).toBe(140 + (counts['vortex-proxy'] ?? 0));
    expect(counts['vortex-proxy']).toBeGreaterThan(0);
    const kinds = new Set(nexusDefs.map((d) => d.kind));
    for (const k of ['hand', 'rest', 'graphql', 'graphqlInline', 'pending']) {
      expect(kinds.has(k), k).toBe(true);
    }
  });
});
