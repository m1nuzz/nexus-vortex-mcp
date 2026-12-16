import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HAND_HANDLERS } from '../src/hand.js';
import { createFacade, listToolDefinitions } from '../src/server.js';

// Ported-from-pending tools: mocked fetch only, no live Nexus calls, no secrets.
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

function htmlResponse(body: string, status = 200): Response {
  return new Response(body, { status, headers: { 'content-type': 'text/html' } });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function bodyJson(call: FetchCall): any {
  return JSON.parse(String(call.init.body));
}

function gqlFacade(data: unknown) {
  const rec = recorder(() => jsonResponse({ data }));
  return { ...rec, facade: createFacade({ fetchFn: rec.fetchFn, env: ENV }) };
}

const ENV = {
  NEXUS_API_KEY: 'testkey',
  NEXUS_OAUTH_TOKEN_FILE: join(tmpdir(), `nexus-vortex-facade-test-${process.pid}.json`),
} as NodeJS.ProcessEnv;

const POSTS_HTML = `
<html><head><title>Cool Mod Posts</title><meta name="description" content="Posts for Cool Mod"></head>
<body>
<script>var cfg = {"page": 1}; var fake = "</li><li>not a comment</li>";</script>
<p>Posts tab</p>
<a href="https://www.nexusmods.com/skyrimse/mods/12604/posts/4242">thread link</a>
<div data-thread-id="8888"></div>
thread_id=8888
<button onclick="Send('page', 1)">1</button><button onclick="Send('page', 2)">2</button>
<ul>
<li class="comment comment-sticky" id="comment-100">
  <div class="comment-head clearfix"><a class="comment-user" href="/profile/stickyuser"><img src="https://avatars.nexusmods.com/555/100" title="StickyUser"/></a><div class="comment-details"><span class="comment-name">StickyUser</span></div></div>
  <div class="comment-content"><time class="dst-date-adjust" data-date="1700000000">14 Nov 2023</time><div class="comment-content-text">Pinned rules</div></div>
  <ol class="comment-kids">
    <li class="comment" id="comment-101"><div class="comment-content"><div class="comment-content-text">Noted</div></div></li>
  </ol>
</li>
<li class="comment" id="comment-200">
  <div class="comment-head clearfix"><a class="comment-user" href="/profile/alice"><img src="https://avatars.nexusmods.com/777/100" title="Alice"/></a><div class="comment-details"><span class="comment-name">Alice</span></div></div>
  <div class="comment-content"><time class="dst-date-adjust" data-date="1700001000">15 Nov 2023</time><div class="comment-content-text">How do I install?</div></div>
  <ol class="comment-kids">
    <li class="comment" id="comment-201"><div class="comment-content"><div class="comment-content-text">Same question</div></div></li>
  </ol>
</li>
<li class="comment" id="comment-300">
  <div class="comment-head clearfix"><a class="comment-user" href="/profile/carol"><img src="https://avatars.nexusmods.com/778/100" title="Carol"/></a><div class="comment-details"><span class="comment-name">Carol</span></div></div>
  <div class="comment-content"><time class="dst-date-adjust" data-date="1700002000">16 Nov 2023</time><div class="comment-content-text">Does it work?</div></div>
  <ol class="comment-kids">
    <li class="comment comment-author" id="comment-301"><div class="comment-head clearfix"><a class="comment-user" href="/profile/modauthor"><img src="https://avatars.nexusmods.com/999/100" title="ModAuthor"/></a></div><div class="comment-content"><div class="comment-content-text">Yes, it works.</div></div></li>
  </ol>
</li>
<li class="comment comment-author" id="comment-400">
  <div class="comment-content"><div class="comment-content-text">Author announcement</div></div>
</li>
</ul>
</body></html>`;

describe('registry coverage after the port', () => {
  it('no pending tools remain and every hand tool has a handler', () => {
    const defs = listToolDefinitions().filter((d) => d.kind !== 'vortex-proxy');
    expect(defs.some((d) => d.kind === 'pending')).toBe(false);
    expect(defs.filter((d) => d.kind === 'hand')).toHaveLength(43);
    for (const def of defs) {
      if (def.kind === 'hand') expect(HAND_HANDLERS[def.name], def.name).toBeDefined();
    }
  });
});

describe('ported pending GraphQL tools: valid input', () => {
  it('nexus_get_file_hashes lowercases the md5s and is cached', async () => {
    const { calls, facade } = gqlFacade({ fileHashes: [{ md5: 'a'.repeat(32) }] });
    const r = await facade.callTool('nexus_get_file_hashes', { md5s: 'AAAABBBB, cccc' });
    expect(r.isError).toBe(false);
    expect(bodyJson(calls[0]).query).toContain('fileHashes');
    expect(bodyJson(calls[0]).variables.m).toEqual(['aaaabbbb', 'cccc']);
    await facade.callTool('nexus_get_file_hashes', { md5s: 'AAAABBBB, cccc' });
    expect(calls).toHaveLength(1);
  });

  it('nexus_get_legacy_mods parses gameId:modId pairs and pages', async () => {
    const { calls, facade } = gqlFacade({ legacyMods: { totalCount: 1, nodesCount: 1, nodes: [{ modId: 12604 }] } });
    const r = await facade.callTool('nexus_get_legacy_mods', { ids: '1704:12604, 1303:27251' });
    expect(r.isError).toBe(false);
    expect(JSON.parse(r.text)._returned).toBe(1);
    expect(bodyJson(calls[0]).variables.ids).toEqual([
      { gameId: 1704, modId: 12604 },
      { gameId: 1303, modId: 27251 },
    ]);
    expect(bodyJson(calls[0]).variables).toMatchObject({ offset: 0, count: 20 });
  });

  it('nexus_search_media builds filters and the random sort with seed', async () => {
    const { calls, facade } = gqlFacade({ media: { totalCount: 0, nodes: [] } });
    const r = await facade.callTool('nexus_search_media', {
      general_search: 'cat', game_id: 5, media_type: 'image', sort: 'random', random_seed: 42,
      view_user_blocked_content: true,
    });
    expect(r.isError).toBe(false);
    const vars = bodyJson(calls[0]).variables;
    expect(vars.filter).toEqual({
      generalSearch: [{ value: 'cat' }],
      gameId: [{ value: '5' }],
      type: [{ value: 'image' }],
    });
    expect(vars.sort).toEqual([{ random: { seed: 42 } }]);
    expect(vars.vub).toBe(true);
    expect(bodyJson(calls[0]).query).toContain('query MediaSearch');
  });

  it('nexus_search_media maps newest/oldest/rating/views sorts', async () => {
    for (const [sort, expected] of [
      ['newest', [{ createdAt: { direction: 'DESC' } }]],
      ['oldest', [{ createdAt: { direction: 'ASC' } }]],
      ['rating', [{ rating: { direction: 'DESC' } }]],
      ['views', [{ views: { direction: 'DESC' } }]],
    ] as [string, unknown][]) {
      const { calls, facade } = gqlFacade({ media: { totalCount: 0, nodes: [] } });
      await facade.callTool('nexus_search_media', { sort });
      expect(bodyJson(calls[0]).variables.sort).toEqual(expected);
    }
  });

  it('nexus_create_message filters recipients to digits; mutations are not cached', async () => {
    const { calls, facade } = gqlFacade({ createMessage: { success: true } });
    const r = await facade.callTool('nexus_create_message', { to: '12, x, 34', title: 'Hi', body: 'Body' });
    expect(r.isError).toBe(false);
    expect(bodyJson(calls[0]).variables).toEqual({ t: [12, 34], ti: 'Hi', b: 'Body' });
    await facade.callTool('nexus_create_message', { to: '12, x, 34', title: 'Hi', body: 'Body' });
    expect(calls).toHaveLength(2);
  });

  it('nexus_create_collection builds the manifest payload with schema id and uuid', async () => {
    const { calls, facade } = gqlFacade({ createCollection: { success: true, collectionId: 1, revisionId: 2 } });
    const r = await facade.callTool('nexus_create_collection', {
      name: 'My Col', domain_name: 'skyrimse', author: 'Alice', summary: 'Short',
      game_versions: '1.0, 2.0', adult_content: true, collection_schema_id: 7,
      collection_uuid: 'uuid-1',
      mods_json: JSON.stringify([{ name: 'Mod A', version: '1.0' }]),
    });
    expect(r.isError).toBe(false);
    expect(bodyJson(calls[0]).variables).toEqual({
      c: {
        adultContent: true,
        collectionManifest: {
          info: {
            name: 'My Col', domainName: 'skyrimse', author: 'Alice', summary: 'Short',
            gameVersions: ['1.0', '2.0'],
          },
          mods: [{ name: 'Mod A', version: '1.0' }],
        },
        collectionSchemaId: 7,
      },
      u: 'uuid-1',
    });
  });

  it('nexus_create_collection honours collection_data_json override and auto-generates uuid', async () => {
    const { calls, facade } = gqlFacade({ createCollection: { success: true } });
    const override = { adultContent: false, collectionManifest: { info: { name: 'X' }, mods: [] } };
    await facade.callTool('nexus_create_collection', {
      name: 'Ignored', domain_name: 'skyrimse', author: 'Alice',
      collection_data_json: JSON.stringify(override),
    });
    expect(bodyJson(calls[0]).variables.c).toEqual(override);
    expect(bodyJson(calls[0]).variables.u).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('nexus_create_or_update_revision builds payload and sends collection id', async () => {
    const { calls, facade } = gqlFacade({ createOrUpdateRevision: { success: true, revisionId: 9 } });
    const r = await facade.callTool('nexus_create_or_update_revision', {
      collection_id: 55, name: 'Renamed', mods_json: '[{"name":"M"}]', collection_uuid: 'uuid-2',
    });
    expect(r.isError).toBe(false);
    expect(bodyJson(calls[0]).query).toContain('createOrUpdateRevision');
    expect(bodyJson(calls[0]).variables).toEqual({
      c: {
        adultContent: false,
        collectionManifest: { info: { name: 'Renamed' }, mods: [{ name: 'M' }] },
      },
      i: 55,
      u: 'uuid-2',
    });
  });

  it('nexus_create_tag builds the inline mutation (global appended after adult)', async () => {
    const { calls, facade } = gqlFacade({ createTag: { success: true } });
    const r = await facade.callTool('nexus_create_tag', {
      name: 'Cool', category_id: 3, game_ids: '10, x, 20', global_tag: false, adult: true,
    });
    expect(r.isError).toBe(false);
    expect(bodyJson(calls[0]).query).toBe(
      'mutation { createTag(name: "Cool", categoryId: 3, gameIds: [10, 20], adult: true, global: false) ' +
      '{ ... on CreateTagMutationPayload { success tag { id name } } } }',
    );
    expect(bodyJson(calls[0]).variables).toEqual({});
  });

  it('nexus_update_tag builds the inline mutation with only provided fields', async () => {
    const { calls, facade } = gqlFacade({ updateTag: { success: true } });
    await facade.callTool('nexus_update_tag', { tag_id: 9, global_tag: true });
    expect(bodyJson(calls[0]).query).toBe(
      'mutation { updateTag(id: 9, global: true) { ... on UpdateTagMutationPayload { success tag { id name } } } }',
    );
  });

  it('nexus_reorder_pinned_comments sends string ids in order', async () => {
    const { calls, facade } = gqlFacade({ reorderPinnedComments: { comments: [{ id: 3 }] } });
    const r = await facade.callTool('nexus_reorder_pinned_comments', { comment_ids: '3, 1, 2' });
    expect(r.isError).toBe(false);
    expect(bodyJson(calls[0]).variables).toEqual({ ids: ['3', '1', '2'] });
  });

  it('nexus_track_app_metric parses metadata_json', async () => {
    const { calls, facade } = gqlFacade({ trackAppMetric: { success: true, errors: [] } });
    const r = await facade.callTool('nexus_track_app_metric', {
      event_type: 'collection_started', entity_type: 'collection', entity_id: '55',
      client_string: 'vortex', metadata_json: '{"k":1}',
    });
    expect(r.isError).toBe(false);
    expect(bodyJson(calls[0]).variables).toEqual({
      e: 'collection_started', t: 'collection', i: '55', c: 'vortex', m: { k: 1 },
    });
  });

  it('nexus_get_mods_batch parses domain:modId entries and reshapes nodes', async () => {
    const { calls, facade } = gqlFacade({
      legacyModsByDomain: { totalCount: 1, nodes: [{ modId: 12604 }] },
    });
    const r = await facade.callTool('nexus_get_mods_batch', { mods: 'skyrimse:12604, fallout4:27251' });
    expect(r.isError).toBe(false);
    expect(JSON.parse(r.text)).toEqual({ totalResolved: 1, _returned: 1, mods: [{ modId: 12604 }] });
    expect(bodyJson(calls[0]).variables).toEqual({
      ids: [
        { gameDomain: 'skyrimse', modId: 12604 },
        { gameDomain: 'fallout4', modId: 27251 },
      ],
      offset: 0,
      count: 25,
    });
  });

  it('nexus_search_comments supports term and thread_id filters', async () => {
    const a = gqlFacade({ searchComments: { totalCount: 0, nodes: [] } });
    await a.facade.callTool('nexus_search_comments', { term: 'hello' });
    expect(bodyJson(a.calls[0]).variables.filter).toEqual({ query: [{ value: 'hello', op: 'WILDCARD' }] });

    const b = gqlFacade({ searchComments: { totalCount: 0, nodes: [] } });
    await b.facade.callTool('nexus_search_comments', { thread_id: 77 });
    expect(bodyJson(b.calls[0]).variables.filter).toEqual({ threadId: [{ value: '77', op: 'EQUALS' }] });
    expect(bodyJson(b.calls[0]).variables).toMatchObject({ sort: null, first: 20 });
  });

  it('nexus_create_comment sends reply target as string id or null', async () => {
    const { calls, facade } = gqlFacade({ createComment: { comment: { id: 1 } } });
    await facade.callTool('nexus_create_comment', { thread_id: 42, body: 'Hi', reply_to_id: 7 });
    expect(bodyJson(calls[0]).variables).toEqual({ t: '42', b: 'Hi', r: '7' });
    await facade.callTool('nexus_create_comment', { thread_id: 42, body: 'Hi' });
    expect(bodyJson(calls[1]).variables).toEqual({ t: '42', b: 'Hi', r: null });
  });

  it('nexus_get_files_by_uid reshapes nodes into files/totalFiles', async () => {
    const { calls, facade } = gqlFacade({
      modFilesByUid: { totalCount: 2, nodes: [{ fileId: 1 }, { fileId: 2 }] },
    });
    const r = await facade.callTool('nexus_get_files_by_uid', { uids: '39715562587071, 123' });
    expect(r.isError).toBe(false);
    expect(JSON.parse(r.text)).toEqual({ totalFiles: 2, _returned: 2, files: [{ fileId: 1 }, { fileId: 2 }] });
    expect(bodyJson(calls[0]).variables).toEqual({ uids: ['39715562587071', '123'], offset: 0, count: 50 });
  });

  it('nexus_ignore_user / nexus_unignore_user send userId or userName', async () => {
    const a = gqlFacade({ ignoreUser: { success: true } });
    await a.facade.callTool('nexus_ignore_user', { user_id: 55 });
    expect(bodyJson(a.calls[0]).variables).toEqual({ u: '55', n: null });

    const b = gqlFacade({ unignoreUser: { success: true } });
    await b.facade.callTool('nexus_unignore_user', { username: 'alice' });
    expect(bodyJson(b.calls[0]).query).toContain('unignoreUser');
    expect(bodyJson(b.calls[0]).variables).toEqual({ u: null, n: 'alice' });
  });
});

describe('ported multi-step tools', () => {
  function routedFacade() {
    const rec = recorder((_url, init) => {
      const q = String((init.body as string) ?? '');
      if (q.includes('GameId')) return jsonResponse({ data: { game: { id: 99, domainName: 'skyrimse' } } });
      if (q.includes('ModUid')) return jsonResponse({ data: { mod: { uid: 'uid-1' } } });
      if (q.includes('ModEndorsers')) {
        return jsonResponse({ data: { modEndorsers: { pageInfo: { endCursor: 'c1', hasNextPage: true }, nodes: [{ memberId: 1, name: 'A' }] } } });
      }
      if (q.includes('GlobalCategories')) return jsonResponse({ data: { categories: [{ id: 1 }] } });
      if (q.includes('Categories')) return jsonResponse({ data: { categories: [{ id: 2, name: 'Overhaul' }] } });
      return jsonResponse({ data: {} });
    });
    return { ...rec, facade: createFacade({ fetchFn: rec.fetchFn, env: ENV }) };
  }

  it('nexus_get_mod_endorsers resolves game id, then uid, then endorsers (cached on repeat)', async () => {
    const { calls, facade } = routedFacade();
    const r = await facade.callTool('nexus_get_mod_endorsers', {
      domain_name: 'skyrimse', mod_id: 5, after_cursor: 'ignored-upstream',
    });
    expect(r.isError).toBe(false);
    expect(r.text).toContain('"memberId":1');
    expect(calls).toHaveLength(3);
    expect(bodyJson(calls[2]).variables).toEqual({ modUid: 'uid-1', first: 20 });
    await facade.callTool('nexus_get_mod_endorsers', { domain_name: 'skyrimse', mod_id: 5 });
    expect(calls).toHaveLength(3);
  });

  it('nexus_get_categories global and per-game paths', async () => {
    const { calls, facade } = routedFacade();
    const g = await facade.callTool('nexus_get_categories', { is_global: true });
    expect(g.isError).toBe(false);
    expect(bodyJson(calls[0]).query).toContain('GlobalCategories');
    const d = await facade.callTool('nexus_get_categories', { domain_name: 'skyrimse' });
    expect(d.isError).toBe(false);
    expect(bodyJson(calls[2]).variables).toEqual({ gameId: 99 });
  });
});

describe('ported upload_attachment', () => {
  it('sends graphql-multipart form with operations/map/file and auth headers', async () => {
    let seenForm: FormData | null = null;
    const { calls, fetchFn } = recorder((_url, init) => {
      seenForm = init.body as FormData;
      return jsonResponse({ data: { uploadAttachment: { attachment: { id: 12, filename: 'a.txt', url: 'https://x/a.txt' } } } });
    });
    const facade = createFacade({ fetchFn, env: ENV });
    const content = Buffer.from('hello attachment').toString('base64');
    const r = await facade.callTool('nexus_upload_attachment', {
      filename: 'a.txt', content_base64: content, mime_type: 'text/plain',
    });
    expect(r.isError).toBe(false);
    expect(r.text).toContain('"id": 12');
    expect(calls[0].url).toBe('https://api.nexusmods.com/v2/graphql');
    expect((calls[0].init.headers as Record<string, string>).apikey).toBe('testkey');
    expect(seenForm).not.toBeNull();
    const form = seenForm as unknown as FormData;
    const operations = JSON.parse(String(form.get('operations'))) as { query: string; variables: unknown };
    expect(operations.query).toContain('uploadAttachment');
    expect(operations.variables).toEqual({ file: null });
    expect(JSON.parse(String(form.get('map')))).toEqual({ '0': ['variables.file'] });
    const file = form.get('0') as File;
    expect(file.name).toBe('a.txt');
    expect(file.type).toBe('text/plain');
    expect(await file.text()).toBe('hello attachment');
  });
});

describe('ported scrape tools', () => {
  it('nexus_scrape_page extracts title/meta/text, drops script/style/head, decodes entities', async () => {
    const html = '<html><head><title>Page T</title><meta name="description" content="Desc here">' +
      '<style>.x{color:red}</style></head><body><script>secret()</script>' +
      '<h1>Heading</h1><p>Hello &amp; welcome</p><div>Second line</div></body></html>';
    const { calls, fetchFn } = recorder(() => htmlResponse(html));
    const facade = createFacade({ fetchFn, env: ENV });
    const r = await facade.callTool('nexus_scrape_page', { url: 'https://www.nexusmods.com/skyrimse/mods/1' });
    expect(r.isError).toBe(false);
    const parsed = JSON.parse(r.text) as Record<string, unknown>;
    expect(parsed.title).toBe('Page T');
    expect(parsed.description).toBe('Desc here');
    expect(String(parsed.text)).toContain('Heading\nHello & welcome\nSecond line');
    expect(String(parsed.text)).not.toContain('secret');
    expect(String(parsed.text)).not.toContain('color:red');
    expect((calls[0].init.headers as Record<string, string>)['User-Agent']).toContain('Mozilla/5.0');
    expect((calls[0].init.headers as Record<string, string>).apikey).toBeUndefined();
  });

  it('nexus_scrape_page truncates long text with the upstream marker', async () => {
    const html = `<html><body><p>${'x'.repeat(21000)}</p></body></html>`;
    const { fetchFn } = recorder(() => htmlResponse(html));
    const facade = createFacade({ fetchFn, env: ENV });
    const r = await facade.callTool('nexus_scrape_page', { url: 'https://www.nexusmods.com/skyrimse' });
    expect(r.text).toContain('... (truncated, full page is 21000 chars)');
    expect(JSON.parse(r.text).text.length).toBeLessThan(21000);
  });

  it('nexus_scrape_mod_page extracts author, version and statistics block', async () => {
    const html = '<html><head><title>Cool Mod</title></head><body>' +
      '<div>Author</div><div>Alice</div><div>Version: 1.2.3-beta</div>' +
      '<div>Statistics</div><div>Downloads: 100</div><div>Endorsements: 42</div>' +
      '<p>Description text</p></body></html>';
    const { calls, fetchFn } = recorder(() => htmlResponse(html));
    const facade = createFacade({ fetchFn, env: ENV });
    const r = await facade.callTool('nexus_scrape_mod_page', { domain_name: 'skyrimse', mod_id: 12604 });
    expect(r.isError).toBe(false);
    const parsed = JSON.parse(r.text) as Record<string, unknown>;
    expect(calls[0].url).toBe('https://www.nexusmods.com/skyrimse/mods/12604');
    expect(parsed.author).toBe('Alice');
    expect(parsed.version).toBe('1.2.3-beta');
    expect(String(parsed.stats)).toContain('Downloads: 100');
    expect(String(parsed.text)).toContain('Description text');
  });

  it('nexus_scrape_mod_posts returns sorted thread ids and truncated text', async () => {
    const { calls, fetchFn } = recorder(() => htmlResponse(POSTS_HTML));
    const facade = createFacade({ fetchFn, env: ENV });
    const r = await facade.callTool('nexus_scrape_mod_posts', { domain_name: 'skyrimse', mod_id: 12604 });
    expect(r.isError).toBe(false);
    expect(calls[0].url).toBe('https://www.nexusmods.com/skyrimse/mods/12604?tab=posts');
    const parsed = JSON.parse(r.text) as { thread_ids: number[]; text: string };
    expect(parsed.thread_ids).toEqual([4242, 8888]);
    expect(parsed.text).toContain('How do I install?');
  });

  it('nexus_get_mod_posts parses nested threads with author-reply flags and page info', async () => {
    const { calls, fetchFn } = recorder(() => htmlResponse(POSTS_HTML));
    const facade = createFacade({ fetchFn, env: ENV });
    const r = await facade.callTool('nexus_get_mod_posts', { domain_name: 'skyrimse', mod_id: 12604, page: 2 });
    expect(r.isError).toBe(false);
    expect(calls[0].url).toContain('tab=posts&page=2');
    const parsed = JSON.parse(r.text) as {
      page_info: { page: number; total_pages: number };
      thread_id: number;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      threads: any[];
    };
    expect(parsed.page_info).toEqual({ page: 1, total_pages: 2 });
    expect(parsed.thread_id).toBe(8888);
    expect(parsed.threads).toHaveLength(4);
    expect(parsed.threads[0]).toMatchObject({ comment_id: 100, is_sticky: true, has_author_reply: false });
    expect(parsed.threads[1]).toMatchObject({
      comment_id: 200, author: 'Alice', member_id: 777, timestamp: 1700001000, has_author_reply: false,
    });
    expect(parsed.threads[1].replies[0].comment_id).toBe(201);
    expect(parsed.threads[1].body).toContain('How do I install?');
    expect(parsed.threads[2].has_author_reply).toBe(true);
    expect(parsed.threads[2].replies[0]).toMatchObject({ comment_id: 301, is_author: true, author: 'ModAuthor' });
    expect(parsed.threads[3]).toMatchObject({ comment_id: 400, is_author: true });
  });

  it('nexus_find_unreplied_comments with explicit mod_ids skips sticky/answered/author threads', async () => {
    const { calls, fetchFn } = recorder(() => htmlResponse(POSTS_HTML));
    const facade = createFacade({ fetchFn, env: ENV });
    const r = await facade.callTool('nexus_find_unreplied_comments', {
      domain_name: 'skyrimse', uploader_id: 999, mod_ids: '12604',
    });
    expect(r.isError).toBe(false);
    const parsed = JSON.parse(r.text) as {
      uploader_id: number; scanned: { mods: number; pages: number };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      unreplied: any[];
    };
    expect(parsed.uploader_id).toBe(999);
    expect(parsed.scanned).toEqual({ mods: 1, pages: 1 });
    expect(parsed.unreplied).toHaveLength(1);
    expect(parsed.unreplied[0]).toMatchObject({
      mod_id: 12604, mod_name: null, page: 1, thread_id: 8888, comment_id: 200,
      author: 'Alice', member_id: 777, replies_count: 1,
    });
    expect(calls).toHaveLength(1);
  });

  it('nexus_find_unreplied_comments resolves uploader + mods via validate/graphql when omitted', async () => {
    const { calls, fetchFn } = recorder((url, init) => {
      if (url.startsWith('https://www.nexusmods.com/')) return htmlResponse(POSTS_HTML);
      if (url.includes('/v1/users/validate.json')) return jsonResponse({ user_id: 4242 });
      const q = String((init.body as string) ?? '');
      if (q.includes('UpMods')) {
        return jsonResponse({ data: { mods: { nodes: [{ modId: 12604, name: 'Cool Mod' }] } } });
      }
      return jsonResponse({ data: {} });
    });
    const facade = createFacade({ fetchFn, env: ENV });
    const r = await facade.callTool('nexus_find_unreplied_comments', { domain_name: 'skyrimse' });
    expect(r.isError).toBe(false);
    const parsed = JSON.parse(r.text) as { uploader_id: number; unreplied: { mod_name: string }[] };
    expect(parsed.uploader_id).toBe(4242);
    expect(parsed.unreplied[0].mod_name).toBe('Cool Mod');
    expect(calls.some((c) => c.url.includes('validate.json'))).toBe(true);
  });

  it('nexus_find_unreplied_comments records per-mod page errors instead of failing', async () => {
    const { fetchFn } = recorder((url) => {
      if (url.includes('/mods/99999')) return htmlResponse('blocked', 403);
      return htmlResponse(POSTS_HTML);
    });
    const facade = createFacade({ fetchFn, env: ENV });
    const r = await facade.callTool('nexus_find_unreplied_comments', {
      domain_name: 'skyrimse', uploader_id: 999, mod_ids: '12604,99999',
    });
    expect(r.isError).toBe(false);
    const parsed = JSON.parse(r.text) as {
      scanned: { mods: number; pages: number };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      unreplied: any[];
    };
    expect(parsed.scanned).toEqual({ mods: 2, pages: 1 });
    expect(parsed.unreplied).toHaveLength(2);
    expect(parsed.unreplied[1].mod_id).toBe(99999);
    expect(parsed.unreplied[1].error).toContain('Page returned HTTP 403');
  });
});

describe('ported pending tools: validation errors', () => {
  it('nexus_get_legacy_mods rejects malformed pairs before any request', async () => {
    const { calls, facade } = gqlFacade({});
    const r = await facade.callTool('nexus_get_legacy_mods', { ids: 'skyrimse:12604' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('ids must be comma-separated gameId:modId pairs');
    expect(calls).toHaveLength(0);
  });

  it('nexus_search_comments requires exactly one of term/thread_id', async () => {
    const { calls, facade } = gqlFacade({});
    for (const args of [{}, { term: 'x', thread_id: 1 }]) {
      const r = await facade.callTool('nexus_search_comments', args);
      expect(r.isError).toBe(true);
      expect(r.text).toContain('provide exactly one of term or thread_id');
    }
    expect(calls).toHaveLength(0);
  });

  it('nexus_create_collection / revision reject invalid JSON inputs', async () => {
    const { calls, facade } = gqlFacade({});
    const badMods = await facade.callTool('nexus_create_collection', {
      name: 'C', domain_name: 'skyrimse', author: 'A', mods_json: '{not json',
    });
    expect(badMods.isError).toBe(true);
    expect(badMods.text).toContain('mods_json is not valid JSON');

    const badPayload = await facade.callTool('nexus_create_or_update_revision', {
      collection_id: 1, collection_data_json: '[1,2]',
    });
    expect(badPayload.isError).toBe(true);
    expect(badPayload.text).toContain('collection_data_json must be a JSON object');
    expect(calls).toHaveLength(0);
  });

  it('nexus_create_message / reorder / ignore reject empty id sets', async () => {
    const { calls, facade } = gqlFacade({});
    expect((await facade.callTool('nexus_create_message', { to: 'x,y', title: 't', body: 'b' })).text)
      .toContain('no valid recipient user IDs');
    expect((await facade.callTool('nexus_reorder_pinned_comments', { comment_ids: 'x' })).text)
      .toContain('no valid comment IDs');
    expect((await facade.callTool('nexus_ignore_user', {})).text)
      .toContain('provide user_id or username');
    expect((await facade.callTool('nexus_track_app_metric', {
      event_type: 'collection_started', entity_type: 'collection', entity_id: '1', metadata_json: 'nope',
    })).text).toContain('metadata_json must be a valid JSON object string');
    expect(calls).toHaveLength(0);
  });

  it('nexus_get_mods_batch / nexus_get_files_by_uid return structured bad-entry errors, no request', async () => {
    const { calls, facade } = gqlFacade({});
    const batch = await facade.callTool('nexus_get_mods_batch', { mods: 'skyrimse, fallout4:abc' });
    expect(batch.isError).toBe(false);
    expect(JSON.parse(batch.text)).toEqual({
      error: 'Invalid entries (expected "domain:modId"):',
      entries: ['skyrimse', 'fallout4:abc'],
    });

    const files = await facade.callTool('nexus_get_files_by_uid', { uids: '12a, 34' });
    expect(JSON.parse(files.text)).toEqual({
      error: 'Invalid uids (expected numeric strings):',
      entries: ['12a'],
    });
    expect(calls).toHaveLength(0);

    expect((await facade.callTool('nexus_get_files_by_uid', { uids: ',' })).text)
      .toContain('provide at least one numeric mod UID');
    expect((await facade.callTool('nexus_get_mods_batch', { mods: ',' })).text)
      .toContain('provide at least one "domain:modId" entry');
  });

  it('nexus_upload_attachment rejects invalid base64 without a request', async () => {
    const { calls, fetchFn } = recorder(() => jsonResponse({}));
    const facade = createFacade({ fetchFn, env: ENV });
    const r = await facade.callTool('nexus_upload_attachment', {
      filename: 'a.txt', content_base64: '!!!not-base64!!!',
    });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('content_base64 is not valid base64');
    expect(calls).toHaveLength(0);
  });

  it('domain-bearing multi-step tools reject invalid slugs (_check_domain) before requests', async () => {
    const { calls, fetchFn } = recorder(() => jsonResponse({}));
    const facade = createFacade({ fetchFn, env: ENV });
    for (const [tool, args] of [
      ['nexus_get_mod_endorsers', { domain_name: 'Skyrim SE', mod_id: 1 }],
      ['nexus_get_categories', { domain_name: 'Skyrim SE' }],
      ['nexus_find_unreplied_comments', { domain_name: 'Skyrim SE', uploader_id: 1, mod_ids: '1' }],
    ] as [string, Record<string, unknown>][]) {
      const r = await facade.callTool(tool, args);
      expect(r.isError, tool).toBe(true);
      expect(r.text, tool).toContain('invalid domain_name');
    }
    expect(calls).toHaveLength(0);
  });

  it('nexus_get_categories requires exactly one selector; endorsers reports unknown domain as JSON', async () => {
    const { fetchFn } = recorder((_url, init) => {
      const q = String((init.body as string) ?? '');
      if (q.includes('GameId')) return jsonResponse({ data: { game: null } });
      return jsonResponse({ data: {} });
    });
    const facade = createFacade({ fetchFn, env: ENV });
    expect((await facade.callTool('nexus_get_categories', {})).text)
      .toContain('provide domain_name or set is_global=true');
    expect((await facade.callTool('nexus_get_categories', { domain_name: 'skyrimse', is_global: true })).text)
      .toContain('provide only one of domain_name or is_global');
    const unknown = await facade.callTool('nexus_get_mod_endorsers', { domain_name: 'skyrimse', mod_id: 5 });
    expect(unknown.isError).toBe(false);
    expect(JSON.parse(unknown.text).error).toContain("Unknown domain_name 'skyrimse'");
  });

  it('nexus_scrape_page enforces the nexusmods.com https SSRF guard', async () => {
    const { calls, fetchFn } = recorder(() => htmlResponse('<html></html>'));
    const facade = createFacade({ fetchFn, env: ENV });
    for (const url of [
      'https://evil.example/page',
      'http://www.nexusmods.com/skyrimse',
      'https://www.nexusmods.com.evil.example/skyrimse',
      'https://www.nexusmods.com@evil.example/',
    ]) {
      const r = await facade.callTool('nexus_scrape_page', { url });
      expect(r.isError, url).toBe(true);
      expect(r.text, url).toContain('SSRF guard');
    }
    expect(calls).toHaveLength(0);
    // Bare apex host is accepted by the upstream regex ^https://(www\.)?nexusmods\.com(/|$)
    const ok = await facade.callTool('nexus_scrape_page', { url: 'https://nexusmods.com/skyrimse' });
    expect(ok.isError).toBe(false);
  });
});

describe('ported pending tools: transport/API errors', () => {
  it('maps GraphQL 403 to a tool error with the API message', async () => {
    const { fetchFn } = recorder(() => jsonResponse({ message: 'forbidden thing' }, 403));
    const facade = createFacade({ fetchFn, env: ENV });
    const r = await facade.callTool('nexus_get_file_hashes', { md5s: 'abc' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('GraphQL error 403');
    expect(r.text).toContain('API says: forbidden thing');
    expect(r.text).toContain('Not permitted');
  });

  it('maps GraphQL 429 to a rate-limit tool error', async () => {
    const { fetchFn } = recorder(() => jsonResponse({ message: 'slow down' }, 429));
    const facade = createFacade({ fetchFn, env: ENV });
    const r = await facade.callTool('nexus_search_media', {});
    expect(r.isError).toBe(true);
    expect(r.text).toContain('GraphQL error 429');
    expect(r.text).toContain('API says: slow down');
  });

  it('maps network failures on GraphQL mutations', async () => {
    const { fetchFn } = recorder(() => {
      throw new TypeError('socket hangup');
    });
    const facade = createFacade({ fetchFn, env: ENV });
    const r = await facade.callTool('nexus_create_comment', { thread_id: 1, body: 'hi' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('Network error: TypeError: socket hangup');
  });

  it('maps REST 429 during uploader resolution in find_unreplied', async () => {
    const { fetchFn } = recorder(() => jsonResponse({ message: 'quota' }, 429));
    const facade = createFacade({ fetchFn, env: ENV });
    const r = await facade.callTool('nexus_find_unreplied_comments', { domain_name: 'skyrimse' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('Rate limit exceeded');
  });

  it('maps scrape HTTP 403 and network failures', async () => {
    const blocked = createFacade({
      fetchFn: recorder(() => htmlResponse('blocked', 403)).fetchFn, env: ENV,
    });
    const r403 = await blocked.callTool('nexus_scrape_page', { url: 'https://www.nexusmods.com/skyrimse' });
    expect(r403.isError).toBe(true);
    expect(r403.text).toContain('Page returned HTTP 403');

    const net = createFacade({
      fetchFn: recorder(() => {
        throw new TypeError('ECONNRESET');
      }).fetchFn,
      env: ENV,
    });
    const rNet = await net.callTool('nexus_scrape_mod_posts', { domain_name: 'skyrimse', mod_id: 1 });
    expect(rNet.isError).toBe(true);
    expect(rNet.text).toContain('Network error fetching https://www.nexusmods.com/skyrimse/mods/1?tab=posts');
  });

  it('maps upload HTTP errors with the GraphQL error payload', async () => {
    const { fetchFn } = recorder(() => jsonResponse({ errors: [{ message: 'bad file' }] }, 403));
    const facade = createFacade({ fetchFn, env: ENV });
    const r = await facade.callTool('nexus_upload_attachment', {
      filename: 'a.txt', content_base64: Buffer.from('x').toString('base64'),
    });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('HTTP 403');
    expect(r.text).toContain('bad file');
  });

  it('scrape tools are not cached (repeated calls re-fetch, like upstream)', async () => {
    const { calls, fetchFn } = recorder(() => htmlResponse('<html><body><p>Hi</p></body></html>'));
    const facade = createFacade({ fetchFn, env: ENV });
    await facade.callTool('nexus_scrape_page', { url: 'https://www.nexusmods.com/skyrimse' });
    await facade.callTool('nexus_scrape_page', { url: 'https://www.nexusmods.com/skyrimse' });
    expect(calls).toHaveLength(2);
  });
});
