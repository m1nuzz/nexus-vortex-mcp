import { describe, expect, it } from 'vitest';
import { createFacade } from '../src/server.js';
import { VORTEX_TOOLS } from '../src/vortex-proxy.js';

type FetchCall = { url: string; init: RequestInit };

function rpcFetch(
  handler: (name: string, args: Record<string, unknown>) => unknown,
  opts: { rpcError?: string } = {},
) {
  const calls: FetchCall[] = [];
  const fetchFn = async (url: string, init: RequestInit = {}): Promise<Response> => {
    calls.push({ url, init });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const msg = JSON.parse(String(init.body ?? '{}')) as any;
    if (msg.method === 'initialize') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    if (opts.rpcError) {
      return new Response(JSON.stringify({
        jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: opts.rpcError },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const { name, arguments: args } = msg.params as { name: string; arguments: Record<string, unknown> };
    const result = handler(name, args ?? {});
    // A handler may return a raw CallToolResult ({ isError, content }) to
    // simulate an extension-side tool failure instead of a success payload.
    const isRawResult = result !== null && typeof result === 'object' && !Array.isArray(result)
      && ('isError' in result || 'content' in result);
    const toolResult = isRawResult
      ? result
      : { content: [{ type: 'text', text: JSON.stringify(result) }] };
    return new Response(JSON.stringify({
      jsonrpc: '2.0', id: msg.id, result: toolResult,
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { calls, fetchFn: fetchFn as never };
}

describe('vortex proxy tools', () => {
  it('forwards vortex_list_mods to the extension list_mods tool', async () => {
    const { calls, fetchFn } = rpcFetch(() => [{ id: 'mod1', name: 'SkyMod' }]);
    const facade = createFacade({ fetchFn, env: { VORTEX_MCP_PORT: '3701' } as NodeJS.ProcessEnv });
    const r = await facade.callTool('vortex_list_mods', { gameId: 'skyrimse' });
    expect(r.isError).toBe(false);
    expect(r.text).toContain('SkyMod');
    const callMsg = calls.map((c) => String(c.init.body)).find((b) => b.includes('tools/call'))!;
    expect(callMsg).toContain('"name":"list_mods"');
    expect(callMsg).toContain('"gameId":"skyrimse"');
    expect(calls[0].url).toBe('http://127.0.0.1:3701/mcp');
  });

  it('vortex_set_enabled maps to vortex_dispatch setModEnabled', async () => {
    const { calls, fetchFn } = rpcFetch(() => ({ dispatched: true }));
    const facade = createFacade({ fetchFn, env: {} as NodeJS.ProcessEnv });
    const r = await facade.callTool('vortex_set_enabled', { profileId: 'p1', modId: 'm1', enabled: true });
    expect(r.isError).toBe(false);
    const callMsg = calls.map((c) => String(c.init.body)).find((b) => b.includes('tools/call'))!;
    expect(callMsg).toContain('"action":"setModEnabled"');
    expect(callMsg).toContain('"p1"');
    expect(callMsg).toContain('true');
  });

  it('vortex_status summarizes vortex_describe', async () => {
    const { fetchFn } = rpcFetch(() => ({ actions: ['a', 'b'], selectors: [] }));
    const facade = createFacade({ fetchFn, env: {} as NodeJS.ProcessEnv });
    const r = await facade.callTool('vortex_status', {});
    expect(r.isError).toBe(false);
    const parsed = JSON.parse(r.text) as { reachable: boolean; actionsCount: number };
    expect(parsed.reachable).toBe(true);
    expect(parsed.actionsCount).toBe(2);
  });

  it('returns a clear error (no crash) when the extension is unavailable', async () => {
    const fetchFn = (async () => { throw new TypeError('fetch failed'); }) as never;
    const facade = createFacade({ fetchFn, env: { VORTEX_MCP_PORT: '3799' } as NodeJS.ProcessEnv });
    const r = await facade.callTool('vortex_list_profiles', {});
    expect(r.isError).toBe(true);
    expect(r.text).toContain('Vortex extension unavailable');
    expect(r.text).toContain('3799');
  });
});

describe('vortex_offline_* tools are local, not proxied', () => {
  it('VORTEX_TOOLS contains only the 8 online proxy tools, in order', () => {
    expect(VORTEX_TOOLS.map((d) => d.name)).toEqual([
      'vortex_status',
      'vortex_list_profiles',
      'vortex_list_mods',
      'vortex_list_load_order',
      'vortex_list_file_conflicts',
      'vortex_list_mod_rules',
      'vortex_set_enabled',
      'vortex_deploy',
    ]);
    expect(VORTEX_TOOLS.some((d) => d.name.startsWith('vortex_offline_'))).toBe(false);
  });
});
