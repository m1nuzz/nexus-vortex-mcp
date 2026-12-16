import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, openSync, closeSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { NexusApiError, checkDomain, type NexusClient } from './nexus-client.js';
import { OAUTH_AUTHORIZE_URL, pkcePair } from './oauth.js';
import { GAME_ID_QUERY } from './types.js';

type Args = Record<string, unknown>;
type Handler = (client: NexusClient, args: Args) => Promise<string>;

const OAUTH_REGISTER_NOTE =
  'OAuth applications on Nexus Mods are registered by EMAILING support@nexusmods.com ' +
  '(name, short description, logo, source link, callback URI) - there is no self-serve web UI yet. ' +
  'Then set NEXUS_OAUTH_CLIENT_ID (and optionally NEXUS_OAUTH_CLIENT_SECRET / ' +
  'NEXUS_OAUTH_REDIRECT_URI) in the MCP server \'environment\' config.';

function requireDomain(clientArgs: Args): string {
  const err = checkDomain(clientArgs.domain_name);
  if (err) throw new NexusApiError(err);
  return String(clientArgs.domain_name);
}

const MOD_SEARCH_FIELDS = `
      modId uid name summary author version downloads endorsements fileSize
      adultContent status supportsVortex pictureUrl thumbnailUrl
      createdAt updatedAt
      game { domainName name }
      modCategory { name }
      uploader { memberId name }
`;

const SEARCH_MODS_QUERY = `
query SearchMods($filter: ModsFilter, $sort: [ModsSort!], $offset: Int, $count: Int) {
  mods(filter: $filter, sort: $sort, offset: $offset, count: $count) {
    totalCount
    nodes {${MOD_SEARCH_FIELDS}}
  }
}
`;

const MOD_DETAIL_QUERY = `
query ModDetail($modId: ID!, $gameId: ID!) {
  mod(modId: $modId, gameId: $gameId) {
    modId uid name summary description author version downloads endorsements
    fileSize adultContent status supportsVortex directDownloadEnabled
    pictureUrl thumbnailUrl thumbnailLargeUrl
    createdAt updatedAt
    tags { name }
    modCategory { name }
    game { domainName name }
    uploader { memberId name avatar }
    modRequirements { nexusRequirements { nodes { modName url notes } } }
  }
  modFiles(modId: $modId, gameId: $gameId) {
    fileId name version category sizeInBytes totalDownloads date description
  }
}
`;

const USER_BY_ID_QUERY = `
query UserById($id: Int!) {
  user(id: $id) {
    memberId name about avatar modCount joined kudos
    contributedModCount collectionCount recognizedAuthor lastActive posts
  }
}
`;

const USER_BY_NAME_QUERY = `
query UserByName($name: String!) {
  userByName(name: $name) {
    memberId name about avatar modCount joined kudos
    contributedModCount collectionCount recognizedAuthor lastActive posts
  }
}
`;

const COLLECTIONS_SEARCH_QUERY = `
query SearchCollections($filter: CollectionsSearchFilter, $sort: [CollectionsSearchSort!], $offset: Int, $count: Int) {
  collectionsV2(filter: $filter, sort: $sort, offset: $offset, count: $count) {
    totalCount
    nodes {
      slug name summary endorsements totalDownloads uniqueDownloads
      overallRating overallRatingCount recentRating recentRatingCount
      createdAt updatedAt
      game { domainName name }
      user { name memberId }
    }
  }
}
`;

const GQL_INTROSPECT_QUERY = `
query Introspect($t: String!) {
  __type(name: $t) {
    name kind description
    fields { name description type { name kind ofType { name kind ofType { name kind ofType { name } } } } }
    inputFields { name description type { name kind ofType { name kind ofType { name } } } }
    enumValues { name description }
  }
}
`;

const USERS_SEARCH_QUERY = `
query SearchUsers($filter: UsersSearchFilter, $sort: [UsersSearchSort!], $offset: Int, $count: Int) {
  users(filter: $filter, sort: $sort, offset: $offset, count: $count) {
    totalCount nodesCount
    nodes {
      memberId name about avatar modCount joined kudos
      contributedModCount collectionCount recognizedAuthor lastActive posts
    }
  }
}
`;

const GAMES_SEARCH_QUERY = `
query SearchGames($filter: GamesSearchFilter, $sort: [GamesSearchSort!], $offset: Int, $count: Int) {
  games(filter: $filter, sort: $sort, offset: $offset, count: $count) {
    totalCount nodesCount
    nodes {
      domainName name id modCount downloadCount collectionCount
      genre forumUrl supportsVortex approvedAt
    }
  }
}
`;

const MODS_SORT_MAP: Record<string, string> = {
  relevance: 'relevance', name: 'name', downloads: 'downloads',
  unique_downloads: 'uniqueDownloads', endorsements: 'endorsements',
  created_at: 'createdAt', updated_at: 'updatedAt', size: 'size',
  last_comment: 'lastComment',
};
const COLLECTION_SORT_MAP: Record<string, string> = {
  endorsements: 'endorsements', downloads: 'downloads', created_at: 'createdAt',
  updated_at: 'updatedAt', rating: 'rating', recent_rating: 'recentRating',
  relevance: 'relevance',
};

function pageDump(payload: unknown, rl: Record<string, string>, root: string, hint?: string): string {
  const page = payload && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)[root]
    : undefined;
  if (page && typeof page === 'object' && 'totalCount' in (page as Record<string, unknown>)) {
    const nodes = (page as { nodes?: unknown[] }).nodes ?? [];
    const out: Record<string, unknown> = { ...(page as Record<string, unknown>), nodes, _returned: nodes.length };
    if (hint) out._hint = hint;
    out._rl = rl;
    return JSON.stringify(out);
  }
  return JSON.stringify(
    payload && typeof payload === 'object' && !Array.isArray(payload)
      ? { ...(payload as Record<string, unknown>), _rl: rl }
      : { result: payload, _rl: rl });
}

async function gameIdFor(client: NexusClient, domain: string): Promise<unknown> {
  const { payload } = await client.graphql(GAME_ID_QUERY, { domain });
  const data = payload as { game?: { id?: unknown } } | null;
  return data?.game?.id ?? null;
}

async function downloadModFile(client: NexusClient, args: Args): Promise<string> {
  const domain = requireDomain(args);
  const modId = args.mod_id as number;
  const fileId = args.file_id as number;
  const destination = typeof args.destination === 'string' ? args.destination : null;
  const key = typeof args.key === 'string' ? args.key : null;
  const expires = typeof args.expires === 'number' ? args.expires : null;
  const maxBytes = typeof args.max_bytes === 'number' ? args.max_bytes : 10 * 1024 * 1024 * 1024;

  let expectedSha256: string | null = null;
  try {
    const info = await client.request('GET', `/v1/games/${domain}/mods/${modId}/files/${fileId}.json`);
    const vurl = (info.payload as { external_virus_scan_url?: unknown } | null)?.external_virus_scan_url;
    if (typeof vurl === 'string') {
      const m = vurl.match(/[0-9a-fA-F]{64}/);
      if (m) expectedSha256 = m[0].toLowerCase();
    }
  } catch { /* best-effort; verification below skips when unobtainable */ }

  const query: Record<string, unknown> = {};
  if (key !== null) query.key = key;
  if (expires !== null) query.expires = expires;
  const link = await client.request(
    'GET', `/v1/games/${domain}/mods/${modId}/files/${fileId}/download_link.json`,
    { params: Object.keys(query).length ? query : undefined });
  const payload = link.payload as unknown;
  const mirrors = Array.isArray(payload) ? payload
    : payload && typeof payload === 'object' ? (payload as { result?: unknown }).result
    : null;
  if (!Array.isArray(mirrors) || mirrors.length === 0) {
    throw new NexusApiError('no download mirrors returned for this file.');
  }
  const first = (mirrors[0] ?? {}) as { URI?: unknown; name?: unknown; short_name?: unknown };
  const uri = typeof first.URI === 'string' ? first.URI : null;
  if (!uri) throw new NexusApiError('download link response had no URI.');

  const rawName = typeof first.name === 'string' ? first.name : '';
  let filename = '';
  try { filename = basename(new URL(rawName).pathname); } catch { filename = basename(rawName); }
  filename = [...filename]
    .map((ch) => (ch.codePointAt(0)! < 0x20 || '<>:"/\\|?*'.includes(ch) ? '_' : ch))
    .join('')
    .trim()
    .replace(/^[. ]+|[. ]+$/g, '');
  if (!filename) filename = `${domain}_mod${modId}_file${fileId}.bin`;

  const destDir = destination ? resolve(destination) : process.cwd();
  try {
    mkdirSync(destDir, { recursive: true });
  } catch (e) {
    throw new NexusApiError(`cannot use destination '${destination}': ${e instanceof Error ? e.message : String(e)}`);
  }
  const outPath = resolve(join(destDir, filename));
  const rel = relative(destDir, outPath);
  if (rel.startsWith('..') || rel === '') {
    throw new NexusApiError(`filename '${filename}' escapes the destination directory.`);
  }
  const existed = existsSync(outPath);
  const tmpPath = join(destDir, `.${filename}.${process.pid}.part`);
  const md5 = createHash('md5');
  const sha256 = createHash('sha256');
  let total = 0;
  let exceeded = false;
  const fd = openSync(tmpPath, 'w');
  try {
    let response: Response;
    // Stream without Nexus auth headers; the CDN URL is self-authorizing.
    const doFetch = (u: string, i?: RequestInit) => client.fetchRaw(u, i);
    try {
      response = await doFetch(uri, { redirect: 'follow', signal: AbortSignal.timeout(120_000) });
    } catch (e) {
      throw new NexusApiError(`network error during download: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!response.ok) {
      throw new NexusApiError(
        `CDN returned HTTP ${response.status} for the file download (expired link or premium required?). ` +
        'Re-run to mint a fresh link.');
    }
    const write = (chunk: Uint8Array): void => {
      total += chunk.length;
      if (total > maxBytes) { exceeded = true; return; }
      md5.update(chunk);
      sha256.update(chunk);
      writeSync(fd, chunk);
    };
    const body = response.body as unknown as { getReader?: () => { read: () => Promise<{ done: boolean; value?: Uint8Array }> } } | null;
    if (body && typeof body.getReader === 'function') {
      const reader = body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) write(value);
        if (exceeded) break;
      }
    } else {
      write(new Uint8Array(await response.arrayBuffer()));
    }
    if (exceeded) {
      throw new NexusApiError(`file exceeded max_bytes=${maxBytes}; aborted and deleted the partial file.`);
    }
  } catch (e) {
    try { closeSync(fd); } catch { /* ignore */ }
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    if (e instanceof NexusApiError) throw e;
    throw new NexusApiError(`could not write '${outPath}': ${e instanceof Error ? e.message : String(e)}`);
  }
  closeSync(fd);

  const digestMd5 = md5.digest('hex');
  const digestSha256 = sha256.digest('hex');
  let verified = false;
  let verifiedNote = '';
  if (expectedSha256) {
    if (expectedSha256 === digestSha256) {
      verified = true;
      verifiedNote = 'sha256 matches v1 file_info external_virus_scan_url';
    } else {
      try { unlinkSync(tmpPath); } catch { /* ignore */ }
      throw new NexusApiError(
        `SHA-256 mismatch: expected ${expectedSha256}, got ${digestSha256}; ` +
        'the file was deleted and no file was written.');
    }
  } else {
    try {
      const { payload: data } = await client.graphql(
        'query($m: String!) { fileHash(md5: $m) { md5 modFileId fileName fileType gameId } }',
        { m: digestMd5 });
      const entry = (data as { fileHash?: { modFileId?: unknown } } | null)?.fileHash;
      if (entry && Number(entry.modFileId) === Number(fileId)) {
        verified = true;
        verifiedNote = 'md5 matches v2 fileHash(md5) for this file_id';
      } else {
        verifiedNote = 'no expected hash obtainable (no v1 md5, and v2 fileHash(md5) did not ' +
          'resolve to a file matching this file_id)';
      }
    } catch (e) {
      verifiedNote = `checksum confirm unavailable (v2 fileHash failed): ${e instanceof Error ? e.message : String(e)}`;
    }
  }
  renameSync(tmpPath, outPath);
  return JSON.stringify({
    file: outPath, bytes: total, md5: digestMd5, sha256: digestSha256,
    verified, verified_note: verifiedNote, overwrote: existed,
    mirror: (first.short_name as string | undefined) ?? rawName, _rl: link.rl,
  });
}

export const HAND_HANDLERS: Record<string, Handler> = {
  nexus_validate_key: async (client) => {
    const { payload, rl } = await client.request('GET', '/v1/users/validate.json');
    return client.dump(payload, rl);
  },

  nexus_get_games: async (client, args) => {
    const includeUnapproved = args.include_unapproved === true;
    const { payload, rl } = await client.request('GET', '/v1/games.json', {
      params: { include_unapproved: String(includeUnapproved) },
    });
    let result = payload;
    if (typeof args.filter === 'string' && args.filter.length > 0 && Array.isArray(payload)) {
      const needle = args.filter.toLowerCase();
      result = payload.filter((g) => {
        const rec = g as { name?: unknown; domain_name?: unknown };
        return String(rec.name ?? '').toLowerCase().includes(needle) ||
          String(rec.domain_name ?? '').toLowerCase().includes(needle);
      });
    }
    return client.dump(result, rl);
  },

  nexus_get_mod_files: async (client, args) => {
    const domain = requireDomain(args);
    const category = typeof args.category === 'string' && args.category.length > 0 ? args.category : null;
    const { payload, rl } = await client.request(
      'GET', `/v1/games/${domain}/mods/${String(args.mod_id)}/files.json`,
      { params: category ? { category } : undefined });
    return client.dump(payload, rl);
  },

  nexus_get_download_link: async (client, args) => {
    const domain = requireDomain(args);
    const query: Record<string, unknown> = {};
    if (typeof args.key === 'string') query.key = args.key;
    if (typeof args.expires === 'number') query.expires = args.expires;
    const { payload, rl } = await client.request(
      'GET', `/v1/games/${domain}/mods/${String(args.mod_id)}/files/${String(args.file_id)}/download_link.json`,
      { params: Object.keys(query).length ? query : undefined });
    return client.dump(payload, rl);
  },

  nexus_download_mod_file: downloadModFile,

  nexus_search_mods: async (client, args) => {
    const flt: Record<string, unknown> = {};
    if (args.term) flt.name = [{ value: args.term, op: 'WILDCARD' }];
    if (args.domain_name) {
      const err = checkDomain(args.domain_name);
      if (err) throw new NexusApiError(err);
      flt.gameDomainName = [{ value: args.domain_name, op: 'EQUALS' }];
    }
    if (args.min_endorsements !== null && args.min_endorsements !== undefined) {
      flt.endorsements = [{ value: args.min_endorsements, op: 'GTE' }];
    }
    if (args.min_downloads !== null && args.min_downloads !== undefined) {
      flt.downloads = [{ value: args.min_downloads, op: 'GTE' }];
    }
    if (args.exclude_adult === true) flt.adultContent = [{ value: false, op: 'EQUALS' }];
    const sortKey = MODS_SORT_MAP[String(args.sort ?? 'endorsements')] ?? 'endorsements';
    const { payload, rl } = await client.graphql(SEARCH_MODS_QUERY, {
      filter: Object.keys(flt).length ? flt : null,
      sort: [{ [sortKey]: { direction: args.direction ?? 'DESC' } }],
      offset: args.offset ?? 0,
      count: args.count ?? 20,
    });
    return pageDump(payload, rl, 'mods',
      'Paginate: offset += _returned while offset < totalCount. Page size may be capped silently by the server.');
  },

  nexus_get_mod_v2: async (client, args) => {
    const domain = requireDomain(args);
    const gameId = await gameIdFor(client, domain);
    if (!gameId) {
      const { payload } = await client.graphql(GAME_ID_QUERY, { domain });
      return JSON.stringify({
        error: `Unknown domain_name '${domain}' (game lookup returned no id).`,
        game: payload,
      });
    }
    const { payload, rl } = await client.graphql(MOD_DETAIL_QUERY, {
      modId: args.mod_id, gameId,
    });
    return client.dump(payload, rl);
  },

  nexus_get_user_v2: async (client, args) => {
    const hasId = Boolean(args.member_id);
    const hasName = Boolean(args.username);
    if (hasId === hasName) throw new NexusApiError('provide exactly one of member_id or username.');
    const res = hasId
      ? await client.graphql(USER_BY_ID_QUERY, { id: args.member_id })
      : await client.graphql(USER_BY_NAME_QUERY, { name: args.username });
    const data = res.payload as { user?: unknown; userByName?: unknown } | null;
    const user = data?.user ?? data?.userByName;
    if (user) return JSON.stringify(user);
    return client.dump(res.payload, res.rl);
  },

  nexus_search_collections: async (client, args) => {
    const flt: Record<string, unknown> = {};
    if (args.term) flt.generalSearch = [{ value: args.term, op: 'WILDCARD' }];
    if (args.domain_name) flt.gameDomain = [{ value: args.domain_name, op: 'EQUALS' }];
    const sortKey = COLLECTION_SORT_MAP[String(args.sort ?? 'endorsements')] ?? 'endorsements';
    const { payload, rl } = await client.graphql(COLLECTIONS_SEARCH_QUERY, {
      filter: Object.keys(flt).length ? flt : null,
      sort: [{ [sortKey]: { direction: args.direction ?? 'DESC' } }],
      offset: args.offset ?? 0,
      count: args.count ?? 20,
    });
    return pageDump(payload, rl, 'collectionsV2');
  },

  nexus_search_users: async (client, args) => {
    const flt = args.mode === 'exact'
      ? { nameExact: [{ value: args.term }] }
      : { nameWildcard: [{ value: args.term, op: 'WILDCARD' }] };
    const { payload, rl } = await client.graphql(USERS_SEARCH_QUERY, {
      filter: flt,
      sort: [{ [String(args.sort ?? 'relevance')]: { direction: args.direction ?? 'ASC' } }],
      offset: args.offset ?? 0,
      count: args.count ?? 20,
    });
    return pageDump(payload, rl, 'users');
  },

  nexus_search_games: async (client, args) => {
    const flt = args.term ? { name: [{ value: args.term, op: 'WILDCARD' }] } : null;
    const { payload, rl } = await client.graphql(GAMES_SEARCH_QUERY, {
      filter: flt,
      sort: [{ [String(args.sort ?? 'downloads')]: { direction: args.direction ?? 'DESC' } }],
      offset: args.offset ?? 0,
      count: args.count ?? 20,
    });
    return pageDump(payload, rl, 'games');
  },

  nexus_resolve_domain: async (client, args) => {
    const { payload, rl } = await client.graphql(GAMES_SEARCH_QUERY, {
      filter: { name: [{ value: args.game_name, op: 'WILDCARD' }] },
      sort: [{ downloads: { direction: 'DESC' } }],
      offset: 0,
      count: 10,
    });
    return pageDump(payload, rl, 'games');
  },

  nexus_graphql_introspect: async (client, args) => {
    const { payload, rl } = await client.graphql(GQL_INTROSPECT_QUERY, { t: args.type_name });
    return client.dump(payload, rl);
  },

  nexus_graphql_query: async (client, args) => {
    const raw = typeof args.variables === 'string' ? args.variables : '{}';
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      throw new NexusApiError(`variables is not valid JSON (${e instanceof Error ? e.message : String(e)}).`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new NexusApiError('variables must be a JSON object string.');
    }
    const { payload, rl } = await client.graphql(String(args.query), parsed as Record<string, unknown>);
    return client.dump(payload, rl);
  },

  nexus_oauth_login: async (client, args) => {
    const oauth = client.oauth;
    if (!oauth.clientId()) {
      throw new NexusApiError(`NEXUS_OAUTH_CLIENT_ID is not set. ${OAUTH_REGISTER_NOTE}`);
    }
    const redirectUri = typeof args.redirect_uri === 'string' && args.redirect_uri.length > 0
      ? args.redirect_uri
      : oauth.redirectUri();
    const scope = typeof args.scope === 'string' ? args.scope : 'public';
    const { verifier, challenge } = pkcePair();
    const state = pkcePair().verifier.slice(0, 22);
    oauth.pending = { verifier, state, redirect_uri: redirectUri, scope };
    const qs = new URLSearchParams({
      client_id: oauth.clientId(), response_type: 'code', scope,
      redirect_uri: redirectUri, state, code_challenge_method: 'S256', code_challenge: challenge,
    });
    return JSON.stringify({
      authorize_url: `${OAUTH_AUTHORIZE_URL}?${qs.toString()}`,
      redirect_uri: redirectUri,
      state,
      instructions:
        '1. Open authorize_url in a browser and approve the application. ' +
        '2. From the final redirect URL copy the \'code\' query parameter ' +
        '(e.g. http://localhost/callback?code=XXXX -> XXXX). ' +
        '3. Call nexus_oauth_exchange with that code.',
    }, null, 2);
  },

  nexus_oauth_exchange: async (client, args) => {
    const oauth = client.oauth;
    const pending = oauth.pending;
    if (!pending) throw new NexusApiError('no pending login. Run nexus_oauth_login first.');
    const state = typeof args.state === 'string' ? args.state : null;
    if (state && state !== pending.state) {
      throw new NexusApiError('state mismatch - restart the login with nexus_oauth_login.');
    }
    if (!oauth.clientId()) {
      throw new NexusApiError(`NEXUS_OAUTH_CLIENT_ID is not set. ${OAUTH_REGISTER_NOTE}`);
    }
    const form: Record<string, string> = {
      grant_type: 'authorization_code',
      redirect_uri: pending.redirect_uri,
      scope: pending.scope,
      client_id: oauth.clientId(),
      code: String(args.code ?? '').trim(),
      code_verifier: pending.verifier,
    };
    if (oauth.clientSecret()) form.client_secret = oauth.clientSecret();
    const reply = await oauth.tokenRequest(form);
    oauth.save(oauth.tokensFromReply(reply));
    client.clearCache();
    oauth.pending = null;
    const { payload, rl } = await client.request('GET', '/v1/users/validate.json');
    return client.dump(payload, rl);
  },

  nexus_oauth_status: async (client) => {
    const oauth = client.oauth;
    const tokens = oauth.load();
    const info: Record<string, unknown> = {
      client_id_configured: Boolean(oauth.clientId()),
      client_secret_configured: Boolean(oauth.clientSecret()),
      redirect_uri: oauth.redirectUri(),
      pending_login: oauth.pending !== null,
      logged_in: false,
      token_file: oauth.tokenFile(),
    };
    if (tokens) {
      const nowSec = Math.floor(Date.now() / 1000);
      info.logged_in = Boolean(tokens.access_token);
      info.token_prefix = `${String(tokens.access_token ?? '').slice(0, 12)}...`;
      info.expires_at = tokens.expires_at ?? null;
      info.expires_in_seconds = tokens.expires_at ? Math.max(0, tokens.expires_at - nowSec) : null;
      info.scope = tokens.scope ?? null;
      info.has_refresh_token = Boolean(tokens.refresh_token);
    }
    return JSON.stringify(info, null, 2);
  },

  nexus_oauth_refresh: async (client) => {
    const oauth = client.oauth;
    const tokens = oauth.load();
    if (!tokens) throw new NexusApiError('not logged in. Run nexus_oauth_login.');
    const refreshed = await oauth.refresh(tokens);
    if (!refreshed) {
      throw new NexusApiError('refresh failed (token revoked or invalid). Log in again with nexus_oauth_login.');
    }
    return JSON.stringify({
      refreshed: true, expires_at: refreshed.expires_at, scope: refreshed.scope ?? null,
    }, null, 2);
  },

  nexus_oauth_logout: async (client) => {
    client.oauth.clear();
    client.clearCache();
    client.oauth.pending = null;
    return JSON.stringify({ logged_out: true });
  },
};
