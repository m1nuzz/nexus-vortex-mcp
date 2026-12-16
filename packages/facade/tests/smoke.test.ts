import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, '..', 'dist', 'cli.js');

describe('stdio smoke', () => {
  it('dist/cli.js starts and answers tools/list with 157 tools', async () => {
    expect(existsSync(cli), 'dist/cli.js missing — run npm run build first').toBe(true);
    const proc = spawn(process.execPath, [cli], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    proc.stdout.on('data', (d: Buffer) => { out += d.toString(); });
    const send = (o: unknown) => proc.stdin.write(`${JSON.stringify(o)}\n`);
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    try {
      const deadline = Date.now() + 20_000;
      let tools: { name: string }[] | undefined;
      while (Date.now() < deadline) {
        for (const line of out.split('\n')) {
          if (!line.trim()) continue;
          try {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const msg = JSON.parse(line) as any;
            if (msg.id === 2) tools = msg.result?.tools;
          } catch { /* partial line */ }
        }
        if (tools) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      expect(tools, 'no tools/list response').toBeDefined();
      expect(tools).toHaveLength(157);
      expect(tools!.some((t) => t.name === 'nexus_search_mods')).toBe(true);
      expect(tools!.some((t) => t.name === 'vortex_deploy')).toBe(true);
      for (const name of [
        'vortex_offline_games', 'vortex_offline_profiles', 'vortex_offline_mods',
        'vortex_offline_load_order', 'vortex_offline_conflicts', 'vortex_offline_duplicates',
        'vortex_offline_stale', 'vortex_offline_history', 'vortex_offline_info',
      ]) {
        expect(tools!.some((t) => t.name === name), name).toBe(true);
      }
    } finally {
      proc.kill();
    }
  }, 30_000);
});
