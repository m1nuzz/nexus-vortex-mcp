import { describe, expect, it, vi } from 'vitest';
import { createFacade } from '../src/server.js';
import { pkcePair } from '../src/oauth.js';

type FetchCall = { url: string; init: RequestInit };
type Handler = (url: string, init: RequestInit) => Response;

function recorder(handler: Handler) {
  const calls: FetchCall[] = [];
  const fetchFn = async (url: string, init: RequestInit = {}): Promise<Response> => {
    calls.push({ url, init });
    return handler(url, init);
  };
  return { calls, fetchFn: fetchFn as never };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'x-rl-hourly-remaining': '99' },
  });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function bodyJson(call: FetchCall): any {
  return JSON.parse(String(call.init.body));
}

const ENV = { NEXUS_API_KEY: 'testkey' } as NodeJS.ProcessEnv;

describe('hand-ported core tools (mocked fetch, no live Nexus)', () => {
  it('nexus_validate_key hits /v1/users/validate.json with apikey header', async () => {
    const { calls, fetchFn } = recorder(() => jsonResponse({ user_id: 7, username: 'tester' }));
    const facade = createFacade({ fetchFn, env: ENV });
    const r = await facade.callTool('nexus_validate_key', {});
    expect(r.isError).toBe(false);
    expect(r.text).toContain('"username":"tester"');
    expect(r.text).toContain('"x-rl-hourly-remaining"');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain('/v1/users/validate.json');
    expect((calls[0].init.headers as Record<string, string>).apikey).toBe('testkey');
  });

  it('nexus_get_games applies the client-side substring filter', async () => {
    const { fetchFn } = recorder(() => jsonResponse([
      { id: 1, domain_name: 'skyrimspecialedition', name: 'Skyrim Special Edition' },
      { id: 2, domain_name: 'fallout4', name: 'Fallout 4' },
    ]));
    const facade = createFacade({ fetchFn, env: ENV });
    const r = await facade.callTool('nexus_get_games', { filter: 'sky' });
    expect(r.isError).toBe(false);
    const parsed = JSON.parse(r.text) as { result: unknown[] };
    expect(parsed.result).toHaveLength(1);
    expect((parsed.result[0] as { domain_name: string }).domain_name).toBe('skyrimspecialedition');
  });

  it('nexus_search_mods builds the GraphQL filter/sort and adds pagination hint', async () => {
    const { calls, fetchFn } = recorder(() => jsonResponse({
      data: { mods: { totalCount: 1, nodes: [{ modId: 42, name: 'SkyMod' }] } },
    }));
    const facade = createFacade({ fetchFn, env: ENV });
    const r = await facade.callTool('nexus_search_mods', { term: 'sky', domain_name: 'skyrimspecialedition' });
    expect(r.isError).toBe(false);
    expect(r.text).toContain('"_returned":1');
    expect(r.text).toContain('Paginate');
    const body = bodyJson(calls[0]);
    expect(body.query).toContain('query SearchMods');
    expect(body.variables.filter.name).toEqual([{ value: 'sky', op: 'WILDCARD' }]);
    expect(body.variables.filter.gameDomainName).toEqual([{ value: 'skyrimspecialedition', op: 'EQUALS' }]);
    expect(body.variables.sort).toEqual([{ endorsements: { direction: 'DESC' } }]);
  });

  it('nexus_get_mod_v2 resolves the game id first, then the detail query', async () => {
    const { calls, fetchFn } = recorder((_url, init) => {
      const q = String((init.body as string) ?? '');
      if (q.includes('GameId')) return jsonResponse({ data: { game: { id: 99, domainName: 'skyrimspecialedition' } } });
      return jsonResponse({ data: { mod: { modId: 5, name: 'M' }, modFiles: [] } });
    });
    const facade = createFacade({ fetchFn, env: ENV });
    const r = await facade.callTool('nexus_get_mod_v2', { domain_name: 'skyrimspecialedition', mod_id: 5 });
    expect(r.isError).toBe(false);
    expect(calls).toHaveLength(2);
    expect(bodyJson(calls[1]).variables).toEqual({ modId: 5, gameId: 99 });
    expect(bodyJson(calls[1]).query).toContain('query ModDetail');
  });

  it('nexus_get_download_link forwards key/expires query params', async () => {
    const { calls, fetchFn } = recorder(() => jsonResponse([{ URI: 'https://cdn.example/f.zip', name: 'f.zip' }]));
    const facade = createFacade({ fetchFn, env: ENV });
    const r = await facade.callTool('nexus_get_download_link', {
      domain_name: 'skyrimse', mod_id: 1, file_id: 2, key: 'k', expires: 123,
    });
    expect(r.isError).toBe(false);
    expect(calls[0].url).toContain('/download_link.json?');
    expect(calls[0].url).toContain('key=k');
    expect(calls[0].url).toContain('expires=123');
  });

  it('nexus_download_mod_file falls back to the native Vortex download on free accounts', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { createHash } = await import('node:crypto');
    const dir = mkdtempSync(join(tmpdir(), 'nvm-'));
    const src = join(dir, 'source.zip');
    writeFileSync(src, 'hello');
    const md5 = createHash('md5').update('hello').digest('hex');
    const bridge = vi.fn(async (url: string, init?: RequestInit) => {
      expect(String(url)).toContain('/rpc');
      const body = JSON.parse(String(init?.body ?? '{}')) as { operation: string };
      if (body.operation === 'vortex_download_nxm') return jsonResponse({ result: { started: true } });
      return jsonResponse({
        result: { items: [{ nexusFileId: 2, state: 'finished', path: src, md5 }] },
      });
    });
    vi.stubGlobal('fetch', bridge);
    const { calls, fetchFn } = recorder(() => jsonResponse([]));
    const facade = createFacade({ fetchFn, env: ENV });
    const r = await facade.callTool('nexus_download_mod_file', {
      domain_name: 'skyrimse', mod_id: 1, file_id: 2, destination: dir,
    });
    expect(r.isError).toBe(false);
    const parsed = JSON.parse(r.text) as { file: string; verified: boolean; mirror: string };
    expect(parsed.verified).toBe(true);
    expect(parsed.mirror).toBe('vortex-native');
    expect(calls).toHaveLength(0);
    vi.unstubAllGlobals();
  });

  it('treats a started Vortex download as in flight and skips a new nxm trigger', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { createHash } = await import('node:crypto');
    const dir = mkdtempSync(join(tmpdir(), 'nvm-'));
    const src = join(dir, 'source.zip');
    writeFileSync(src, 'hello');
    const md5 = createHash('md5').update('hello').digest('hex');
    let nxmCalls = 0;
    let polls = 0;
    const bridge = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { operation: string };
      if (body.operation === 'vortex_download_nxm') {
        nxmCalls++;
        return jsonResponse({ result: { started: true } });
      }
      polls += 1;
      const state = polls <= 1 ? 'started' : 'finished';
      return jsonResponse({
        result: { items: [{ nexusFileId: 2, state, path: src, md5 }] },
      });
    });
    vi.stubGlobal('fetch', bridge);
    const { fetchFn } = recorder(() => jsonResponse([]));
    const facade = createFacade({ fetchFn, env: ENV });
    const r = await facade.callTool('nexus_download_mod_file', {
      domain_name: 'skyrimse', mod_id: 1, file_id: 2, destination: dir,
    });
    expect(r.isError).toBe(false);
    expect(nxmCalls).toBe(0);
    vi.unstubAllGlobals();
  });

  it('skips the nxm trigger when a finished Vortex download already exists', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { createHash } = await import('node:crypto');
    const dir = mkdtempSync(join(tmpdir(), 'nvm-'));
    const src = join(dir, 'source.zip');
    writeFileSync(src, 'hello');
    const md5 = createHash('md5').update('hello').digest('hex');
    let nxmCalls = 0;
    const bridge = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { operation: string };
      if (body.operation === 'vortex_download_nxm') {
        nxmCalls++;
        return jsonResponse({ result: { started: true } });
      }
      return jsonResponse({
        result: { items: [{ nexusFileId: 2, state: 'finished', path: src, md5 }] },
      });
    });
    vi.stubGlobal('fetch', bridge);
    const { fetchFn } = recorder(() => jsonResponse([]));
    const facade = createFacade({ fetchFn, env: ENV });
    const r = await facade.callTool('nexus_download_mod_file', {
      domain_name: 'skyrimse', mod_id: 1, file_id: 2, destination: dir,
    });
    expect(r.isError).toBe(false);
    expect(nxmCalls).toBe(0);
    vi.unstubAllGlobals();
  });

  it('resolves a relative Vortex path against a string download root', async () => {
    const { mkdirSync, mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { createHash } = await import('node:crypto');
    const root = mkdtempSync(join(tmpdir(), 'nvm-root-'));
    const dir = mkdtempSync(join(tmpdir(), 'nvm-'));
    const nested = join(root, 'skyrimse', 'sub');
    mkdirSync(nested, { recursive: true });
    const src = join(nested, 'source.zip');
    writeFileSync(src, 'hello');
    const md5 = createHash('md5').update('hello').digest('hex');
    const bridge = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { operation: string };
      if (body.operation === 'vortex_download_root') return jsonResponse({ result: { root } });
      if (body.operation === 'vortex_download_nxm') return jsonResponse({ result: { started: true } });
      return jsonResponse({
        result: { items: [{ nexusFileId: 2, state: 'finished', path: 'sub/source.zip', md5 }] },
      });
    });
    vi.stubGlobal('fetch', bridge);
    const { fetchFn } = recorder(() => jsonResponse([]));
    const facade = createFacade({ fetchFn, env: ENV });
    const r = await facade.callTool('nexus_download_mod_file', {
      domain_name: 'skyrimse', mod_id: 1, file_id: 2, destination: dir,
    });
    expect(r.isError).toBe(false);
    const parsed = JSON.parse(r.text) as { file: string; verified: boolean; bytes: number };
    expect(parsed.verified).toBe(true);
    expect(parsed.bytes).toBe(5);
    expect(parsed.file).toBe(join(dir, 'source.zip'));
    vi.unstubAllGlobals();
  });

  it('rejects invalid domain slugs before any request', async () => {
    const { calls, fetchFn } = recorder(() => jsonResponse({}));
    const facade = createFacade({ fetchFn, env: ENV });
    const r = await facade.callTool('nexus_get_mod', { domain_name: 'Skyrim SE', mod_id: 1 });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('invalid domain_name');
    expect(calls).toHaveLength(0);
  });
});

describe('generic dispatch tools', () => {
  it('nexus_track_mod (generic REST) posts params + form data', async () => {
    const { calls, fetchFn } = recorder(() => jsonResponse({ message: 'tracked' }));
    const facade = createFacade({ fetchFn, env: ENV });
    const r = await facade.callTool('nexus_track_mod', { domain_name: 'skyrimse', mod_id: 9 });
    expect(r.isError).toBe(false);
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].url).toContain('domain_name=skyrimse');
    expect(String(calls[0].init.body)).toContain('mod_id=9');
  });

  it('nexus_get_preferences (generic GraphQL) sends the literal query', async () => {
    const { calls, fetchFn } = recorder(() => jsonResponse({ data: { preferences: { adult: true } } }));
    const facade = createFacade({ fetchFn, env: ENV });
    const r = await facade.callTool('nexus_get_preferences', {});
    expect(r.isError).toBe(false);
    expect(bodyJson(calls[0]).query).toContain('preferences');
  });

  it('nexus_get_files_v2 (game-id two-step) resolves gameId then queries files', async () => {
    const { calls, fetchFn } = recorder((_url, init) => {
      const q = String((init.body as string) ?? '');
      if (q.includes('GameId')) return jsonResponse({ data: { game: { id: 17 } } });
      return jsonResponse({ data: { modFiles: [{ fileId: 3 }] } });
    });
    const facade = createFacade({ fetchFn, env: ENV });
    const r = await facade.callTool('nexus_get_files_v2', { domain_name: 'skyrimse', mod_id: 4 });
    expect(r.isError).toBe(false);
    expect(bodyJson(calls[1]).variables.gameId).toBe(17);
  });

  it('caches repeated identical GETs (games detail)', async () => {
    const { calls, fetchFn } = recorder(() => jsonResponse({ id: 1, name: 'Skyrim' }));
    const facade = createFacade({ fetchFn, env: ENV });
    await facade.callTool('nexus_get_game', { domain_name: 'skyrimse' });
    await facade.callTool('nexus_get_game', { domain_name: 'skyrimse' });
    expect(calls).toHaveLength(1);
  });

  it('nexus_scrape_page (formerly pending) executes via web fetch and strips markup', async () => {
    const { calls, fetchFn } = recorder(
      () => new Response('<html><head><title>T</title></head><body><p>Hello</p></body></html>', { status: 200 }),
    );
    const facade = createFacade({ fetchFn, env: ENV });
    const r = await facade.callTool('nexus_scrape_page', { url: 'https://www.nexusmods.com/skyrimse/mods/1' });
    expect(r.isError).toBe(false);
    expect(r.text).toContain('Hello');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://www.nexusmods.com/skyrimse/mods/1');
  });

  it('maps Nexus API errors to tool errors with status hints', async () => {
    const { fetchFn } = recorder(() => jsonResponse({ message: 'nope' }, 404));
    const facade = createFacade({ fetchFn, env: ENV });
    const r = await facade.callTool('nexus_get_mod', { domain_name: 'skyrimse', mod_id: 404 });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('API error 404');
    expect(r.text).toContain('API says: nope');
  });
});

describe('OAuth helpers', () => {
  it('PKCE pair: verifier >= 43 chars, challenge is S256 base64url', async () => {
    const { verifier, challenge } = pkcePair();
    expect(verifier.length).toBeGreaterThanOrEqual(43);
    expect(challenge).not.toContain('=');
    expect(challenge).not.toContain('+');
    const { createHash } = await import('node:crypto');
    const expected = createHash('sha256').update(verifier).digest('base64url');
    expect(challenge).toBe(expected);
  });

  it('nexus_oauth_login without client id errors clearly', async () => {
    const { fetchFn } = recorder(() => jsonResponse({}));
    const facade = createFacade({ fetchFn, env: {} as NodeJS.ProcessEnv });
    const r = await facade.callTool('nexus_oauth_login', {});
    expect(r.isError).toBe(true);
    expect(r.text).toContain('NEXUS_OAUTH_CLIENT_ID is not set');
  });
});
