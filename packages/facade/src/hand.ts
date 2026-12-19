import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, openSync, closeSync, renameSync, unlinkSync, writeSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { NexusApiError, checkDomain, type NexusClient } from './nexus-client.js';
import { OAUTH_AUTHORIZE_URL, pkcePair } from './oauth.js';
import { GAME_ID_QUERY } from './types.js';
import { VortexProxy } from './vortex-proxy.js';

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
  let key = typeof args.key === 'string' ? args.key : null;
  let expires = typeof args.expires === 'number' ? args.expires : null;
  const maxBytes = typeof args.max_bytes === 'number' ? args.max_bytes : 10 * 1024 * 1024 * 1024;
  if (key === null || expires === null) {
    // Free accounts: let Vortex download natively (nxm protocol + its own free
    // "Download manually" button), then copy the file to disk with hash checks.
    const viaVortex = await downloadViaVortex(domain, modId, fileId, destination, maxBytes);
    if (viaVortex !== null) return viaVortex;
  }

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

// ---------------------------------------------------------------------------
// Ported pending tools (formerly "pending"): faithful ports of the Talya
// Python bodies. GraphQL query texts are copied verbatim from the Python
// sources (v2_account / v2_admin / v2_content / v2_interactions / v2_misc /
// web_scrape). Python helpers: _split_ids, _opt, _qlit/_inline_args,
// _collection_manifest, _gql_page, _check_domain.
// ---------------------------------------------------------------------------

function splitIds(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  return raw.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
}

function optStr(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Mirror Python _gql_call: dump the GraphQL `data` payload with the _rl snapshot. */
async function gqlCall(client: NexusClient, query: string, variables: Record<string, unknown>): Promise<string> {
  const { payload, rl } = await client.graphql(query, variables);
  return client.dump(payload, rl);
}

/** Mirror Python json.dumps literal rendering (default separators, ASCII-escaped). */
function pythonJsonLiteral(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string') {
    const encoded = JSON.stringify(value);
    let out = '';
    for (let j = 0; j < encoded.length; j += 1) {
      const code = encoded.charCodeAt(j);
      out += code > 126 ? `\\u${code.toString(16).padStart(4, '0')}` : encoded[j];
    }
    return out;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `[${value.map((v) => pythonJsonLiteral(v)).join(', ')}]`;
  if (isRecord(value)) {
    const entries = Object.entries(value).map(([k, v]) => `${JSON.stringify(k)}: ${pythonJsonLiteral(v)}`);
    return `{${entries.join(', ')}}`;
  }
  return String(value);
}

/** Mirror Python _inline_args + _qlit (json.dumps literal) for inline mutations. */
function inlineArgs(parts: [string, unknown][]): string {
  const out: string[] = [];
  for (const [name, value] of parts) {
    if (value === null || value === undefined) continue;
    out.push(`${name}: ${pythonJsonLiteral(value)}`);
  }
  return out.join(', ');
}

/** Python: `[int(g) for g in _split_ids(game_ids) if g.isdigit()] or None` (when game_ids is not None). */
function tagGameIds(value: unknown): number[] | null {
  if (typeof value !== 'string') return null;
  const ids = splitIds(value).filter((g) => /^\d+$/.test(g)).map((g) => Number(g));
  return ids.length > 0 ? ids : null;
}

const LEGACY_MODS_QUERY =
  'query($ids: [CompositeIdInput!]!, $offset: Int, $count: Int) { legacyMods(ids: $ids, offset: $offset, count: $count) { totalCount nodesCount nodes { ' +
  MOD_SEARCH_FIELDS +
  '} } }';

const MODS_BATCH_QUERY = `
query ModsByDomain($ids: [CompositeDomainWithIdInput!]!, $offset: Int, $count: Int) {
  legacyModsByDomain(ids: $ids, offset: $offset, count: $count) {
    totalCount
    nodes {
${MOD_SEARCH_FIELDS}
    }
  }
}
`;

const MOD_UID_QUERY = `
query ModUid($modId: ID!, $gameId: ID!) {
  mod(modId: $modId, gameId: $gameId) { uid }
}
`;

const MOD_ENDORSERS_QUERY = `
query ModEndorsers($modUid: ID!, $first: Int) {
  modEndorsers(modUid: $modUid, first: $first) {
    pageInfo { endCursor hasNextPage }
    nodes { memberId name avatar modCount kudos contributedModCount collectionCount }
  }
}
`;

const CATEGORIES_QUERY = `
query Categories($gameId: Int) {
  categories(gameId: $gameId) {
    id name parentId description approved createdAt updatedAt
  }
}
`;

const GLOBAL_CATEGORIES_QUERY = `
query GlobalCategories {
  categories(global: true) {
    id name parentId description approved createdAt updatedAt
  }
}
`;

const COMMENTS_SEARCH_QUERY = `
query SearchComments($filter: CommentsSearchFilter, $sort: [CommentsSearchSort!], $first: Int) {
  searchComments(filter: $filter, sort: $sort, first: $first) {
    totalCount timeTaken
    nodes {
      id body createdAt updatedAt likesCount isPinned
      creator { memberId name avatar }
    }
  }
}
`;

const MOD_FILES_BY_UID_QUERY = `
query ModFilesByUid($uids: [ID!]!, $offset: Int, $count: Int) {
  modFilesByUid(uids: $uids, offset: $offset, count: $count) {
    nodes {
      fileId name version category sizeInBytes totalDownloads date description
    }
    totalCount
  }
}
`;

// Media search query, verbatim from nexus_search_media in v2_account.py.
const MEDIA_SEARCH_QUERY = `query MediaSearch($filter: MediaSearchFilter, $sort: [MediaSearchSort!], $offset: Int, $count: Int, $vub: Boolean) {
  media(filter: $filter, sort: $sort, offset: $offset, count: $count, viewUserBlockedContent: $vub) {
    totalCount nodesCount
    nodes {
      __typename
      ... on Image { id name title caption description url thumbnailUrl siteUrl adult rating views allowComments allowRating createdAt mediaStatus owner { memberId name } game { id name domainName } }
      ... on SupporterImage { id name title caption description url thumbnailUrl siteUrl rating views allowComments allowRating createdAt mediaStatus owner { memberId name } game { id name domainName } }
      ... on Video { id title description link thumbnailUrl siteUrl rating views allowComments allowRating createdAt mediaStatus owner { memberId name } game { id name domainName } }
    }
  }
}`;

/** Mirror Python _collection_manifest (name/domain/author only when non-empty strings). */
function collectionManifest(args: Args): { info: Record<string, unknown>; mods: unknown[] } {
  const info: Record<string, unknown> = {};
  const required: [string, string][] = [
    ['name', 'name'],
    ['domain_name', 'domainName'],
    ['author', 'author'],
  ];
  for (const [prop, key] of required) {
    const value = args[prop];
    if (typeof value === 'string' && value.length > 0) info[key] = value;
  }
  if (typeof args.summary === 'string') info.summary = args.summary;
  if (typeof args.description === 'string') info.description = args.description;
  if (typeof args.author_url === 'string') info.authorUrl = args.author_url;
  if (typeof args.game_versions === 'string' && args.game_versions.length > 0) {
    info.gameVersions = splitIds(args.game_versions);
  }
  let mods: unknown[] = [];
  const modsJson = args.mods_json;
  if (typeof modsJson === 'string' && modsJson.trim().length > 0) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(modsJson);
    } catch (e) {
      throw new NexusApiError(`mods_json is not valid JSON (${e instanceof Error ? e.message : String(e)}).`);
    }
    if (!Array.isArray(parsed)) throw new NexusApiError('mods_json must be a JSON array.');
    mods = parsed;
  }
  return { info, mods };
}

/** Build the CollectionPayload for create_collection / create_or_update_revision. */
function collectionPayload(args: Args, includeSchemaId: boolean): Record<string, unknown> {
  if (typeof args.collection_data_json === 'string') {
    let payload: unknown;
    try {
      payload = JSON.parse(args.collection_data_json);
    } catch (e) {
      throw new NexusApiError(
        `collection_data_json is not valid JSON (${e instanceof Error ? e.message : String(e)}).`);
    }
    if (!isRecord(payload)) throw new NexusApiError('collection_data_json must be a JSON object.');
    return payload;
  }
  const payload: Record<string, unknown> = {
    adultContent: Boolean(args.adult_content),
    collectionManifest: collectionManifest(args),
  };
  if (includeSchemaId && typeof args.collection_schema_id === 'number') {
    payload.collectionSchemaId = args.collection_schema_id;
  }
  return payload;
}

async function getFileHashes(client: NexusClient, args: Args): Promise<string> {
  return gqlCall(
    client,
    'query($m: [String!]!) { fileHashes(md5s: $m) { md5 fileName fileType fileSize gameId modFileId createdAt } }',
    { m: splitIds(args.md5s).map((h) => h.toLowerCase()) },
  );
}

async function getLegacyMods(client: NexusClient, args: Args): Promise<string> {
  const parsed: { gameId: number; modId: number }[] = [];
  for (const pair of splitIds(args.ids)) {
    const idx = pair.indexOf(':');
    const gameId = idx >= 0 ? pair.slice(0, idx) : pair;
    const modId = idx >= 0 ? pair.slice(idx + 1) : '';
    if (!/^\d+$/.test(gameId) || !/^\d+$/.test(modId)) {
      throw new NexusApiError('ids must be comma-separated gameId:modId pairs.');
    }
    parsed.push({ gameId: Number(gameId), modId: Number(modId) });
  }
  if (parsed.length === 0) throw new NexusApiError('no ids provided.');
  const { payload, rl } = await client.graphql(LEGACY_MODS_QUERY, {
    ids: parsed,
    offset: args.offset ?? 0,
    count: args.count ?? 20,
  });
  return pageDump(payload, rl, 'legacyMods');
}

async function searchMedia(client: NexusClient, args: Args): Promise<string> {
  const flt: Record<string, unknown> = {};
  if (typeof args.general_search === 'string') flt.generalSearch = [{ value: args.general_search }];
  if (typeof args.game_id === 'number') flt.gameId = [{ value: String(args.game_id) }];
  if (typeof args.game_name === 'string') flt.gameName = [{ value: args.game_name }];
  if (typeof args.owner === 'string') flt.owner = [{ value: args.owner }];
  if (typeof args.media_type === 'string') flt.type = [{ value: args.media_type }];
  let sortArg: unknown = null;
  if (args.sort === 'newest') sortArg = [{ createdAt: { direction: 'DESC' } }];
  else if (args.sort === 'oldest') sortArg = [{ createdAt: { direction: 'ASC' } }];
  else if (args.sort === 'rating') sortArg = [{ rating: { direction: 'DESC' } }];
  else if (args.sort === 'views') sortArg = [{ views: { direction: 'DESC' } }];
  else if (args.sort === 'random') {
    const rand: Record<string, unknown> = {};
    if (typeof args.random_seed === 'number') rand.seed = Math.trunc(args.random_seed);
    sortArg = [{ random: rand }];
  }
  const { payload, rl } = await client.graphql(MEDIA_SEARCH_QUERY, {
    filter: Object.keys(flt).length > 0 ? flt : null,
    sort: sortArg,
    offset: args.offset ?? 0,
    count: args.count ?? 20,
    vub: typeof args.view_user_blocked_content === 'boolean' ? args.view_user_blocked_content : null,
  });
  return pageDump(payload, rl, 'media');
}

async function createMessage(client: NexusClient, args: Args): Promise<string> {
  const recipients = splitIds(args.to).filter((x) => /^\d+$/.test(x)).map((x) => Number(x));
  if (recipients.length === 0) throw new NexusApiError('no valid recipient user IDs.');
  return gqlCall(
    client,
    'mutation($t: [Int!]!, $ti: String!, $b: String!) { createMessage(to: $t, title: $ti, body: $b) { ... on CreateMessagePayload { success } } }',
    { t: recipients, ti: args.title, b: args.body },
  );
}

async function createCollection(client: NexusClient, args: Args): Promise<string> {
  const payload = collectionPayload(args, true);
  const uuidVal = typeof args.collection_uuid === 'string' && args.collection_uuid.length > 0
    ? args.collection_uuid
    : randomUUID();
  return gqlCall(
    client,
    'mutation($c: CollectionPayload!, $u: String!) { createCollection(collectionData: $c, uuid: $u) { ... on CreateCollectionMutationPayload { success collectionId revisionId } } }',
    { c: payload, u: uuidVal },
  );
}

async function createOrUpdateRevision(client: NexusClient, args: Args): Promise<string> {
  const payload = collectionPayload(args, false);
  const uuidVal = typeof args.collection_uuid === 'string' && args.collection_uuid.length > 0
    ? args.collection_uuid
    : randomUUID();
  return gqlCall(
    client,
    'mutation($c: CollectionPayload!, $i: Int!, $u: String!) { createOrUpdateRevision(collectionData: $c, collectionId: $i, uuid: $u) { ... on CreateOrUpdateRevisionMutationPayload { success collectionId revisionId revisionNumber } } }',
    { c: payload, i: args.collection_id, u: uuidVal },
  );
}

/**
 * Inline tag mutations. Mirrors the Python `_inline_args(...)` call order and
 * the manual `, global: ...` append (the Python `global_=None` kwarg is
 * skipped by _inline_args, then `global` is appended after `adult`).
 */
function tagMutation(args: Args, isUpdate: boolean): string {
  const parts: [string, unknown][] = [];
  if (isUpdate) parts.push(['id', args.tag_id]);
  else parts.push(['name', args.name]);
  if (isUpdate) parts.push(['name', args.name]);
  parts.push(['categoryId', typeof args.category_id === 'number' ? args.category_id : null]);
  parts.push(['gameIds', tagGameIds(args.game_ids)]);
  parts.push(['adult', typeof args.adult === 'boolean' ? args.adult : null]);
  let inline = inlineArgs(parts);
  if (typeof args.global_tag === 'boolean') {
    inline += `, global: ${JSON.stringify(Boolean(args.global_tag))}`;
  }
  return isUpdate
    ? `mutation { updateTag(${inline}) { ... on UpdateTagMutationPayload { success tag { id name } } } }`
    : `mutation { createTag(${inline}) { ... on CreateTagMutationPayload { success tag { id name } } } }`;
}

async function reorderPinnedComments(client: NexusClient, args: Args): Promise<string> {
  const ids = splitIds(args.comment_ids).filter((x) => /^\d+$/.test(x)).map((x) => Number(x));
  if (ids.length === 0) throw new NexusApiError('no valid comment IDs.');
  return gqlCall(
    client,
    'mutation($ids: [ID!]!) { reorderPinnedComments(commentIds: $ids) { ... on ReorderPinnedCommentsMutationPayload { comments { id } } } }',
    { ids: ids.map((i) => String(i)) },
  );
}

async function trackAppMetric(client: NexusClient, args: Args): Promise<string> {
  let metadata: unknown = null;
  if (args.metadata_json !== null && args.metadata_json !== undefined) {
    try {
      metadata = JSON.parse(String(args.metadata_json));
    } catch {
      throw new NexusApiError('metadata_json must be a valid JSON object string.');
    }
  }
  return gqlCall(
    client,
    'mutation($e: AppMetricEventType!, $t: AppMetricEntityType!, $i: String!, $c: String, $m: JSON) { trackAppMetric(eventType: $e, entityType: $t, entityId: $i, clientString: $c, metadata: $m) { ... on TrackAppMetricMutationPayload { success errors } } }',
    {
      e: args.event_type,
      t: args.entity_type,
      i: args.entity_id,
      c: optStr(args.client_string),
      m: metadata,
    },
  );
}

function decodeBase64Strict(value: unknown): Buffer | null {
  if (typeof value !== 'string') return null;
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) return null;
  return Buffer.from(value, 'base64');
}

async function uploadAttachment(client: NexusClient, args: Args): Promise<string> {
  const content = decodeBase64Strict(args.content_base64);
  if (content === null) throw new NexusApiError('content_base64 is not valid base64.');
  const filename = String(args.filename ?? '');
  const mimeType = typeof args.mime_type === 'string' && args.mime_type.length > 0
    ? args.mime_type
    : 'application/octet-stream';
  const query =
    'mutation($file: Upload!) { uploadAttachment(file: $file) ' +
    '{ ... on UploadAttachmentMutationPayload { attachment { id filename url } } } }';
  const operations = JSON.stringify({ query, variables: { file: null } });
  const fileMap = JSON.stringify({ '0': ['variables.file'] });
  let response: Response;
  try {
    const headers = await client.oauth.authHeaders();
    const form = new FormData();
    form.append('operations', operations);
    form.append('map', fileMap);
    form.append('0', new Blob([new Uint8Array(content)], { type: mimeType }), filename);
    response = await client.fetchRaw('https://api.nexusmods.com/v2/graphql', {
      method: 'POST',
      headers,
      body: form,
      signal: AbortSignal.timeout(300_000),
    });
  } catch (e) {
    if (e instanceof NexusApiError) throw e;
    const name = e instanceof Error ? e.name : 'Error';
    throw new NexusApiError(`upload failed: ${name}: ${e instanceof Error ? e.message : String(e)}`);
  }
  let payload: { data?: unknown; errors?: unknown };
  try {
    payload = (await response.json()) as typeof payload;
  } catch (e) {
    const name = e instanceof Error ? e.name : 'Error';
    throw new NexusApiError(`upload failed: ${name}: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (response.status !== 200 || payload?.errors) {
    const errors = JSON.stringify(payload?.errors ?? payload).slice(0, 500);
    throw new NexusApiError(`HTTP ${response.status} ${errors}`);
  }
  return JSON.stringify(payload.data || {}, null, 2);
}

async function getModsBatch(client: NexusClient, args: Args): Promise<string> {
  const entries: { gameDomain: string; modId: number }[] = [];
  const bad: string[] = [];
  const rawMods = typeof args.mods === 'string' ? args.mods : '';
  for (const rawChunk of rawMods.split(',')) {
    const chunk = rawChunk.trim();
    if (!chunk) continue;
    const idx = chunk.lastIndexOf(':');
    const domain = idx >= 0 ? chunk.slice(0, idx) : '';
    const modId = idx >= 0 ? chunk.slice(idx + 1) : '';
    if (idx < 0 || !domain.trim() || !/^\d+$/.test(modId.trim())) {
      bad.push(chunk);
      continue;
    }
    entries.push({ gameDomain: domain.trim(), modId: Number(modId) });
  }
  if (bad.length > 0) {
    return JSON.stringify({ error: 'Invalid entries (expected "domain:modId"):', entries: bad }, null, 2);
  }
  if (entries.length === 0) throw new NexusApiError('provide at least one "domain:modId" entry.');
  const { payload, rl } = await client.graphql(MODS_BATCH_QUERY, {
    ids: entries,
    offset: args.offset ?? 0,
    count: args.count ?? 25,
  });
  const root = isRecord(payload) ? payload.legacyModsByDomain : undefined;
  if (Array.isArray(root)) {
    return JSON.stringify({ totalResolved: root.length, _returned: root.length, mods: root }, null, 2);
  }
  if (isRecord(root) && 'nodes' in root) {
    const nodes = (root.nodes as unknown[]) ?? [];
    const total = 'totalCount' in root ? root.totalCount : nodes.length;
    return JSON.stringify({ totalResolved: total, _returned: nodes.length, mods: nodes }, null, 2);
  }
  return client.dump(payload, rl);
}

async function getModEndorsers(client: NexusClient, args: Args): Promise<string> {
  const domain = requireDomain(args);
  const looked = await client.graphql(GAME_ID_QUERY, { domain });
  const gamePayload = looked.payload;
  const gameId = isRecord(gamePayload) && isRecord(gamePayload.game) ? gamePayload.game.id : null;
  if (!gameId) {
    const game = isRecord(gamePayload) ? { ...gamePayload, _rl: looked.rl } : gamePayload;
    return JSON.stringify(
      { error: `Unknown domain_name '${domain}' (game lookup returned no id).`, game }, null, 2);
  }
  const uidRes = await client.graphql(MOD_UID_QUERY, { modId: args.mod_id, gameId });
  const uidPayload = uidRes.payload;
  const modUid = isRecord(uidPayload) && isRecord(uidPayload.mod) ? uidPayload.mod.uid : null;
  if (!modUid) {
    const mod = isRecord(uidPayload) ? { ...uidPayload, _rl: uidRes.rl } : uidPayload;
    return JSON.stringify(
      { error: `Mod ${String(args.mod_id)} not found in '${domain}' (uid lookup returned nothing).`, mod },
      null, 2);
  }
  // Upstream quirk preserved: after_cursor is accepted but never sent (the
  // Python _MOD_ENDORSERS_QUERY has no $after variable).
  const { payload, rl } = await client.graphql(MOD_ENDORSERS_QUERY, {
    modUid,
    first: args.first ?? 20,
  });
  return client.dump(payload, rl);
}

async function getCategories(client: NexusClient, args: Args): Promise<string> {
  const domain = optStr(args.domain_name);
  if (args.is_global === true) {
    if (domain) throw new NexusApiError('provide only one of domain_name or is_global.');
    return gqlCall(client, GLOBAL_CATEGORIES_QUERY, {});
  }
  if (!domain) throw new NexusApiError('provide domain_name or set is_global=true.');
  const err = checkDomain(domain);
  if (err) throw new NexusApiError(err);
  const looked = await client.graphql(GAME_ID_QUERY, { domain });
  const gamePayload = looked.payload;
  const gameId = isRecord(gamePayload) && isRecord(gamePayload.game) ? gamePayload.game.id : null;
  if (!gameId) {
    const game = isRecord(gamePayload) ? { ...gamePayload, _rl: looked.rl } : gamePayload;
    return JSON.stringify(
      { error: `Unknown domain_name '${domain}' (game lookup returned no id).`, game }, null, 2);
  }
  return gqlCall(client, CATEGORIES_QUERY, { gameId });
}

async function searchComments(client: NexusClient, args: Args): Promise<string> {
  const term = typeof args.term === 'string' ? args.term : null;
  const threadId = typeof args.thread_id === 'number' ? args.thread_id : null;
  if (Boolean(term) === Boolean(threadId)) {
    throw new NexusApiError('provide exactly one of term or thread_id.');
  }
  const flt = threadId
    ? { threadId: [{ value: String(threadId), op: 'EQUALS' }] }
    : { query: [{ value: term, op: 'WILDCARD' }] };
  return gqlCall(client, COMMENTS_SEARCH_QUERY, { filter: flt, sort: null, first: args.count ?? 20 });
}

async function createComment(client: NexusClient, args: Args): Promise<string> {
  const replyToId = typeof args.reply_to_id === 'number' ? args.reply_to_id : null;
  return gqlCall(
    client,
    'mutation($t: ID!, $b: String!, $r: ID) { createComment(commentThreadId: $t, body: $b, replyToId: $r) { ... on CreateCommentMutationPayload { comment { id body createdAt creator { name } } } } }',
    { t: String(args.thread_id), b: args.body, r: replyToId !== null ? String(replyToId) : null },
  );
}

async function getFilesByUid(client: NexusClient, args: Args): Promise<string> {
  const ids: string[] = [];
  const bad: string[] = [];
  const rawUids = typeof args.uids === 'string' ? args.uids : '';
  for (const rawChunk of rawUids.split(',')) {
    const chunk = rawChunk.trim();
    if (!chunk) continue;
    if (/^\d+$/.test(chunk)) ids.push(chunk);
    else bad.push(chunk);
  }
  if (bad.length > 0) {
    return JSON.stringify({ error: 'Invalid uids (expected numeric strings):', entries: bad }, null, 2);
  }
  if (ids.length === 0) throw new NexusApiError('provide at least one numeric mod UID.');
  const { payload, rl } = await client.graphql(MOD_FILES_BY_UID_QUERY, {
    uids: ids,
    offset: args.offset ?? 0,
    count: args.count ?? 50,
  });
  const root = isRecord(payload) ? payload.modFilesByUid : undefined;
  if (isRecord(root)) {
    const nodes = (root.nodes as unknown[]) ?? [];
    const totalFiles = 'totalCount' in root ? root.totalCount : nodes.length;
    return JSON.stringify({ totalFiles, _returned: nodes.length, files: nodes }, null, 2);
  }
  return client.dump(payload, rl);
}

async function ignoreUser(client: NexusClient, args: Args, unignore: boolean): Promise<string> {
  const userId = typeof args.user_id === 'number' ? args.user_id : null;
  const username = typeof args.username === 'string' ? args.username : null;
  if (userId === null && username === null) throw new NexusApiError('provide user_id or username.');
  return gqlCall(
    client,
    unignore
      ? 'mutation($u: ID, $n: String) { unignoreUser(userId: $u, userName: $n) { ... on UnignoreUserMutationPayload { success } } }'
      : 'mutation($u: ID, $n: String) { ignoreUser(userId: $u, userName: $n) { ... on IgnoreUserMutationPayload { success } } }',
    { u: userId !== null ? String(userId) : null, n: username },
  );
}

// ---------------------------------------------------------------------------
// Web scraping tools: faithful ports of web_scrape.py (no API key, no quota).
// Python html.parser behaviour is reproduced with a small tokenizer.
// ---------------------------------------------------------------------------

const SCRAPE_MAX_TEXT_CHARS = 20000;
const SCRAPE_SEARCH_TEXT_MAX = 8000;
const SCRAPE_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const NEXUS_URL_RE = /^https:\/\/(www\.)?nexusmods\.com(\/|$)/;
const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'iframe', 'head', 'template']);
const BLOCK_TAGS = new Set(['br', 'p', 'div', 'li', 'tr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'section', 'article']);

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  copy: '©', reg: '®', trade: '™', hellip: '…', mdash: '—', ndash: '–',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»',
  deg: '°', plusmn: '±', times: '×', divide: '÷', middot: '·', bull: '•',
  euro: '€', pound: '£', yen: '¥', cent: '¢', sup1: '¹', sup2: '²', sup3: '³',
  frac12: '½', frac14: '¼', frac34: '¾', iexcl: '¡', iquest: '¿', szlig: 'ß',
  agrave: 'à', aacute: 'á', acirc: 'â', atilde: 'ã', auml: 'ä', aring: 'å',
  aelig: 'æ', ccedil: 'ç', egrave: 'è', eacute: 'é', ecirc: 'ê', euml: 'ë',
  igrave: 'ì', iacute: 'í', icirc: 'î', iuml: 'ï', ntilde: 'ñ',
  ograve: 'ò', oacute: 'ó', ocirc: 'ô', otilde: 'õ', ouml: 'ö', oslash: 'ø',
  ugrave: 'ù', uacute: 'ú', ucirc: 'û', uuml: 'ü', yacute: 'ý', yuml: 'ÿ',
  Agrave: 'À', Aacute: 'Á', Acirc: 'Â', Atilde: 'Ã', Auml: 'Ä', Aring: 'Å',
  AElig: 'Æ', Ccedil: 'Ç', Egrave: 'È', Eacute: 'É', Ecirc: 'Ê', Euml: 'Ë',
  Igrave: 'Ì', Iacute: 'Í', Icirc: 'Î', Iuml: 'Ï', Ntilde: 'Ñ',
  Ograve: 'Ò', Oacute: 'Ó', Ocirc: 'Ô', Otilde: 'Õ', Ouml: 'Ö', Oslash: 'Ø',
  Ugrave: 'Ù', Uacute: 'Ú', Ucirc: 'Û', Uuml: 'Ü', Yacute: 'Ý',
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[A-Za-z][A-Za-z0-9]+);/g, (whole, ent: string) => {
    if (ent.startsWith('#x') || ent.startsWith('#X')) {
      const code = Number.parseInt(ent.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    if (ent.startsWith('#')) {
      const code = Number.parseInt(ent.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[ent] ?? whole;
  });
}

interface HtmlTagToken {
  kind: 'tag';
  name: string;
  attrs: Record<string, string>;
  closing: boolean;
  selfClosing: boolean;
}
type HtmlToken = HtmlTagToken | { kind: 'text'; text: string };

function findTagEnd(raw: string, start: number): number {
  let quote: string | null = null;
  for (let i = start + 1; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

function parseTag(rawTag: string): HtmlTagToken | null {
  let inner = rawTag.slice(1, -1).trim();
  if (!inner || inner.startsWith('!') || inner.startsWith('?')) return null;
  const closing = inner.startsWith('/');
  if (closing) inner = inner.slice(1).trim();
  const selfClosing = !closing && /\/\s*$/.test(inner);
  const nameMatch = inner.match(/^([A-Za-z][A-Za-z0-9:-]*)/);
  if (!nameMatch) return null;
  const name = nameMatch[1].toLowerCase();
  const attrs: Record<string, string> = {};
  if (!closing) {
    const rest = inner.slice(nameMatch[1].length);
    const attrRe = /([A-Za-z_:][A-Za-z0-9_:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    for (;;) {
      const m = attrRe.exec(rest);
      if (m === null) break;
      const attrName = m[1].toLowerCase();
      const value = m[2] ?? m[3] ?? m[4] ?? '';
      attrs[attrName] = decodeEntities(value);
    }
  }
  return { kind: 'tag', name, attrs, closing, selfClosing };
}

function tokenizeHtml(raw: string): HtmlToken[] {
  const tokens: HtmlToken[] = [];
  let i = 0;
  while (i < raw.length) {
    const lt = raw.indexOf('<', i);
    if (lt === -1) {
      tokens.push({ kind: 'text', text: raw.slice(i) });
      break;
    }
    if (lt > i) tokens.push({ kind: 'text', text: raw.slice(i, lt) });
    if (raw.startsWith('<!--', lt)) {
      const end = raw.indexOf('-->', lt + 4);
      i = end === -1 ? raw.length : end + 3;
      continue;
    }
    const gt = findTagEnd(raw, lt);
    if (gt === -1) {
      tokens.push({ kind: 'text', text: raw.slice(lt) });
      break;
    }
    const tag = parseTag(raw.slice(lt, gt + 1));
    if (tag) tokens.push(tag);
    i = gt + 1;
    // Mirror HTMLParser CDATA mode for script/style: content up to the
    // matching close tag is raw text, never parsed as tags.
    if (tag && !tag.closing && !tag.selfClosing && (tag.name === 'script' || tag.name === 'style')) {
      const closeIdx = raw.toLowerCase().indexOf(`</${tag.name}`, i);
      if (closeIdx === -1) {
        if (i < raw.length) tokens.push({ kind: 'text', text: raw.slice(i) });
        break;
      }
      if (closeIdx > i) tokens.push({ kind: 'text', text: raw.slice(i, closeIdx) });
      i = closeIdx;
    }
  }
  return tokens;
}

/** Mirror _TextExtractor: drops script/style/head, newlines around block tags. */
function extractText(raw: string): string {
  const parts: string[] = [];
  let skipDepth = 0;
  for (const token of tokenizeHtml(raw)) {
    if (token.kind === 'text') {
      if (!skipDepth) parts.push(decodeEntities(token.text));
      continue;
    }
    if (token.closing) {
      if (SKIP_TAGS.has(token.name) && skipDepth > 0) skipDepth -= 1;
      continue;
    }
    if (SKIP_TAGS.has(token.name)) {
      skipDepth += 1;
      if (token.selfClosing && skipDepth > 0) skipDepth -= 1;
    } else if (BLOCK_TAGS.has(token.name)) {
      parts.push('\n');
    }
  }
  const lines = parts.join('').split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
  return lines.join('\n');
}

function truncateText(text: string, limit: number = SCRAPE_MAX_TEXT_CHARS): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n... (truncated, full page is ${text.length} chars)`;
}

/** Mirror _dump_json: compact sorted top-level keys, skipping null/undefined fields. */
function dumpScrapeJson(body: Record<string, unknown>): string {
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(body).sort()) {
    const value = body[key];
    if (value !== null && value !== undefined) sorted[key] = value;
  }
  return JSON.stringify(sorted, null, 2);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function metaContent(raw: string, name: string): string | null {
  const needle = new RegExp(`\\b(?:name|property)\\s*=\\s*["']${escapeRegExp(name)}["']`, 'i');
  for (const m of raw.matchAll(/<meta[^>]*>/gi)) {
    const tag = m[0];
    if (!needle.test(tag)) continue;
    const cm = tag.match(/content\s*=\s*["']([^"']+)["']/i);
    if (cm) return cm[1].replace(/\s+/g, ' ').trim();
  }
  return null;
}

function pageTitle(raw: string): string | null {
  for (const name of ['og:title', 'twitter:title']) {
    const val = metaContent(raw, name);
    if (val) return val;
  }
  const m = raw.match(/<title[^>]*>(.*?)<\/title>/is);
  return m ? m[1].trim() : null;
}

/** Mirror _check_url (SSRF guard): only https://(www.)nexusmods.com/... URLs. */
function checkNexusUrl(url: unknown): string {
  if (typeof url !== 'string' || !url.trim()) {
    throw new NexusApiError('url is required - pass an https://www.nexusmods.com/... page URL.');
  }
  const trimmed = url.trim();
  if (!NEXUS_URL_RE.test(trimmed)) {
    throw new NexusApiError(
      'url must start with https://www.nexusmods.com/ (only nexusmods.com pages can be scraped; ' +
      'other hosts, http:// URLs, and userinfo/ports are rejected as an SSRF guard).');
  }
  return trimmed;
}

async function fetchHtml(client: NexusClient, url: string): Promise<string> {
  let response: Response;
  try {
    response = await client.fetchRaw(url, {
      redirect: 'follow',
      headers: {
        'User-Agent': SCRAPE_USER_AGENT,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    const name = e instanceof Error ? e.name : 'Error';
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new NexusApiError(`Page request to ${url} timed out after 30s. Try again.`);
    }
    throw new NexusApiError(`Network error fetching ${url}: ${name}: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (response.status >= 400) {
    const hint = 'Page returned 403 - Nexus may be blocking automated fetches; retry or use the API tools instead.';
    throw new NexusApiError(`Page returned HTTP ${response.status}. ${hint}`, response.status);
  }
  return response.text();
}

function fieldFromText(text: string, label: string): string | null {
  const re = new RegExp(`(?:^|\\n)\\s*${escapeRegExp(label)}\\s*:?\\s*([^\\n]+)`);
  const m = text.match(re);
  return m ? m[1].trim() : null;
}

function fieldBlockFromText(text: string, label: string): string | null {
  const re = new RegExp(`(?:^|\\n)\\s*${escapeRegExp(label)}\\s*\\n((?:[^\\n]*\\n?){0,6})`);
  const m = text.match(re);
  return m && m[1].trim() ? m[1].trim() : null;
}

function extractThreadIds(raw: string): number[] {
  const ids = new Set<number>();
  for (const m of raw.matchAll(/(?:data-thread-id|thread_id)["']?\s*[:=]\s*["']?(\d+)/g)) ids.add(Number(m[1]));
  for (const m of raw.matchAll(/\/posts\/(\d+)/g)) ids.add(Number(m[1]));
  return [...ids].sort((a, b) => a - b);
}

interface PostNode {
  comment_id: number | null;
  is_sticky: boolean;
  is_author: boolean;
  author: string | null;
  member_id: number | null;
  profile: string | null;
  timestamp: number | null;
  date: string | null;
  body: string;
  replies: PostNode[];
}
type PostThread = PostNode & { has_author_reply: boolean };

/** Mirror _PostsParser / _parse_posts from web_scrape.py. */
function parsePosts(raw: string): {
  page_info: { page: number; total_pages: number };
  thread_id: number | null;
  threads: PostThread[];
} {
  const roots: PostNode[] = [];
  const stack: PostNode[] = [];
  let kidsDepth = 0;
  let inCommentName = false;
  let inTime = false;
  let inBody = false;
  let skipDepth = 0;

  const handleImg = (attrs: Record<string, string>): void => {
    if (!stack.length) return;
    const src = attrs.src || '';
    const m = src.match(/avatars\.nexusmods\.com\/(\d+)\//);
    const top = stack[stack.length - 1];
    if (m && top.member_id === null) {
      top.member_id = Number(m[1]);
      top.author = ((attrs.title || attrs.alt || '').trim()) || null;
    }
  };

  const handleStart = (token: HtmlTagToken): void => {
    const { name, attrs } = token;
    if (SKIP_TAGS.has(name)) { skipDepth += 1; return; }
    const classes = (attrs.class || '').split(/\s+/).filter(Boolean);
    if (name === 'img') { handleImg(attrs); return; }
    if (name === 'li' && classes.includes('comment')) {
      let nodeId: number | null = null;
      const cid = attrs.id || '';
      if (cid.startsWith('comment-') && /^\d+$/.test(cid.slice(8))) nodeId = Number(cid.slice(8));
      const node: PostNode = {
        comment_id: nodeId,
        is_sticky: classes.includes('comment-sticky'),
        is_author: classes.includes('comment-author'),
        author: null,
        member_id: null,
        profile: null,
        timestamp: null,
        date: null,
        body: '',
        replies: [],
      };
      if (stack.length > 0 && kidsDepth > 0) stack[stack.length - 1].replies.push(node);
      else roots.push(node);
      stack.push(node);
    } else if (name === 'ol' && classes.includes('comment-kids')) {
      kidsDepth += 1;
    } else if (name === 'span' && classes.includes('comment-name')) {
      inCommentName = true;
    } else if (name === 'time' && classes.includes('dst-date-adjust')) {
      inTime = true;
      const ts = attrs['data-date'] || '';
      if (/^\d+$/.test(ts) && stack.length > 0) stack[stack.length - 1].timestamp = Number(ts);
    } else if (name === 'div' && classes.includes('comment-content-text')) {
      inBody = true;
    } else if (name === 'a' && classes.includes('comment-user')) {
      const m = (attrs.href || '').match(/\/profile\/([^/?#"']+)/);
      if (m && stack.length > 0) stack[stack.length - 1].profile = m[1];
    }
  };

  const handleEnd = (token: HtmlTagToken): void => {
    const { name } = token;
    if (SKIP_TAGS.has(name)) {
      if (skipDepth > 0) skipDepth -= 1;
      return;
    }
    if (name === 'li') {
      if (stack.length > 0) stack.pop();
    } else if (name === 'ol' && kidsDepth > 0) {
      kidsDepth -= 1;
    } else if (name === 'span' && inCommentName) {
      inCommentName = false;
    } else if (name === 'time') {
      inTime = false;
    } else if (name === 'div' && inBody) {
      inBody = false;
    }
  };

  for (const token of tokenizeHtml(raw)) {
    if (token.kind === 'text') {
      if (skipDepth || !stack.length) continue;
      const node = stack[stack.length - 1];
      const data = decodeEntities(token.text);
      if (inCommentName && node.author === null) {
        const nameText = data.trim();
        if (nameText) node.author = nameText;
      } else if (inTime && node.date === null) {
        const dateText = data.trim();
        if (dateText) node.date = dateText;
      } else if (inBody) {
        node.body += data;
      }
      continue;
    }
    if (token.closing) {
      handleEnd(token);
    } else if (token.selfClosing) {
      // Python handle_startendtag: img is special, everything else start+end.
      if (token.name === 'img') handleImg(token.attrs);
      else { handleStart(token); handleEnd(token); }
    } else {
      handleStart(token);
    }
  }

  const markReplied = (node: PostNode): boolean =>
    Boolean(node.is_author) || node.replies.some((r) => markReplied(r));
  const threads: PostThread[] = roots.map((root) => ({ ...root, has_author_reply: markReplied(root) }));

  const pages: number[] = [];
  for (const m of raw.matchAll(/Send\('page',\s*'?(\d+)'?\)/g)) pages.push(Number(m[1]));
  const totalPages = pages.length > 0 ? Math.max(...pages) : 1;
  const pageMatch = raw.match(/"page":\s*(\d+)/);
  const pageInfo = { page: pageMatch ? Number(pageMatch[1]) : 1, total_pages: totalPages };

  let threadId: number | null = null;
  const tidMatch = raw.match(/thread_id[=:]\s*["']?(\d+)/);
  if (tidMatch) threadId = Number(tidMatch[1]);

  return { page_info: pageInfo, thread_id: threadId, threads };
}

function cleanPostBody(text: string): string {
  return text.split('\n').map((line) => line.trim()).filter((line) => line.length > 0).join('\n');
}

async function scrapePage(client: NexusClient, args: Args): Promise<string> {
  const validated = checkNexusUrl(args.url);
  const raw = await fetchHtml(client, validated);
  return dumpScrapeJson({
    url: validated,
    title: pageTitle(raw),
    description: metaContent(raw, 'description'),
    text: truncateText(extractText(raw)),
  });
}

async function scrapeModPage(client: NexusClient, args: Args): Promise<string> {
  const validated = checkNexusUrl(`https://www.nexusmods.com/${String(args.domain_name)}/mods/${String(args.mod_id)}`);
  const raw = await fetchHtml(client, validated);
  const text = extractText(raw);
  const versionMatch = text.match(/\bVersion\s*:?\s*([0-9][0-9A-Za-z._-]*)/);
  const stats = fieldBlockFromText(text, 'Statistics') || fieldFromText(text, 'Endorsements');
  return dumpScrapeJson({
    url: validated,
    title: pageTitle(raw),
    author: fieldFromText(text, 'Author'),
    version: versionMatch ? versionMatch[1] : null,
    stats,
    text: truncateText(text, SCRAPE_SEARCH_TEXT_MAX + 12000),
  });
}

async function scrapeModPosts(client: NexusClient, args: Args): Promise<string> {
  const validated = checkNexusUrl(
    `https://www.nexusmods.com/${String(args.domain_name)}/mods/${String(args.mod_id)}?tab=posts`);
  const raw = await fetchHtml(client, validated);
  return dumpScrapeJson({
    url: validated,
    title: pageTitle(raw),
    thread_ids: extractThreadIds(raw),
    text: truncateText(extractText(raw), SCRAPE_SEARCH_TEXT_MAX),
  });
}

async function getModPosts(client: NexusClient, args: Args): Promise<string> {
  const page = typeof args.page === 'number' ? args.page : 1;
  const validated = checkNexusUrl(
    `https://www.nexusmods.com/${String(args.domain_name)}/mods/${String(args.mod_id)}?tab=posts&page=${page}`);
  const raw = await fetchHtml(client, validated);
  const parsed = parsePosts(raw);
  return dumpScrapeJson({
    url: validated,
    title: pageTitle(raw),
    page_info: parsed.page_info,
    thread_id: parsed.thread_id,
    threads: parsed.threads,
  });
}

const UPLOADER_MODS_QUERY = `
query UpMods($filter: ModsFilter, $count: Int) {
  mods(filter: $filter, count: $count) { nodes { modId name } }
}
`;

async function findUnrepliedComments(client: NexusClient, args: Args): Promise<string> {
  const domainErr = checkDomain(args.domain_name);
  if (domainErr) throw new NexusApiError(domainErr);
  const domain = String(args.domain_name);
  let uploaderId: number | null = typeof args.uploader_id === 'number' ? args.uploader_id : null;
  if (uploaderId === null) {
    const { payload } = await client.request('GET', '/v1/users/validate.json');
    const memberId = isRecord(payload) ? payload.user_id : undefined;
    if (memberId !== null && memberId !== undefined) {
      const resolved = Number(memberId);
      if (Number.isFinite(resolved)) uploaderId = resolved;
    }
  }
  if (uploaderId === null) {
    throw new NexusApiError('could not resolve the uploader - pass uploader_id or set NEXUS_API_KEY.');
  }
  const pages = typeof args.pages === 'number' ? args.pages : 1;
  const maxMods = typeof args.max_mods === 'number' ? args.max_mods : 25;
  const modIdsRaw = typeof args.mod_ids === 'string' && args.mod_ids.length > 0 ? args.mod_ids : null;

  const targets: { mod_id: unknown; mod_name: string | null }[] = [];
  if (modIdsRaw) {
    for (const rawId of modIdsRaw.split(',')) {
      const mod = rawId.trim();
      if (/^\d+$/.test(mod)) targets.push({ mod_id: Number(mod), mod_name: null });
    }
  } else {
    const { payload } = await client.graphql(UPLOADER_MODS_QUERY, {
      filter: { uploaderId: [{ value: String(uploaderId), op: 'EQUALS' }] },
      count: maxMods,
    });
    const nodes = isRecord(payload) && isRecord(payload.mods) ? payload.mods.nodes : undefined;
    if (!Array.isArray(nodes)) {
      throw new NexusApiError('uploader mods lookup returned no list - check the uploader_id.');
    }
    for (const n of nodes) {
      if (isRecord(n) && n.modId !== null && n.modId !== undefined) {
        targets.push({ mod_id: n.modId, mod_name: typeof n.name === 'string' ? n.name : null });
      }
    }
  }

  const unreplied: Record<string, unknown>[] = [];
  const scanned = { mods: 0, pages: 0 };
  const toScan = modIdsRaw ? targets : targets.slice(0, maxMods);
  for (const target of toScan) {
    const modId = target.mod_id;
    for (let page = 1; page <= pages; page += 1) {
      let validated: string;
      try {
        validated = checkNexusUrl(`https://www.nexusmods.com/${domain}/mods/${String(modId)}?tab=posts&page=${page}`);
      } catch {
        continue;
      }
      let rawText: string;
      try {
        rawText = await fetchHtml(client, validated);
      } catch (e) {
        unreplied.push({ mod_id: modId, error: e instanceof Error ? e.message : String(e) });
        continue;
      }
      const parsed = parsePosts(rawText);
      scanned.pages += 1;
      for (const thread of parsed.threads) {
        if (thread.is_sticky || thread.is_author) continue;
        if (thread.has_author_reply) continue;
        unreplied.push({
          mod_id: modId,
          mod_name: target.mod_name,
          page,
          thread_id: parsed.thread_id,
          comment_id: thread.comment_id,
          author: thread.author,
          member_id: thread.member_id,
          timestamp: thread.timestamp,
          date: thread.date,
          body: truncateText(cleanPostBody(thread.body), 800),
          replies_count: thread.replies.length,
        });
      }
    }
    scanned.mods += 1;
  }

  return dumpScrapeJson({
    uploader_id: uploaderId,
    domain_name: domain,
    scanned,
    unreplied,
    hint: 'Unreplied threads are root comments without any author reply. Check each mod\'s posts tab for context.',
  });
}

const ACTIVE_VORTEX_DOWNLOAD_STATES = new Set([
  'init',
  'started',
  'finalizing',
  'redirect',
  'finished',
]);

/**
 * Free-account native path: Vortex downloads the file itself (nxm protocol +
 * its free "Download manually" button), then we copy it to disk and verify the
 * MD5 Vortex recorded. Returns null when the bridge or the download is absent.
 */
async function downloadViaVortex(
  domain: string,
  modId: number,
  fileId: number,
  destination: string | null,
  maxBytes: number,
): Promise<string | null> {
  const proxy = new VortexProxy();
  const existing = await proxy
    .bridge('vortex_downloads', { gameId: domain, limit: 500 })
    .catch(() => null) as
    | { items?: Array<{ nexusFileId?: number; state?: string }> }
    | null;
  // Only finished or in-flight downloads count: a failed/paused record must not
  // block a retry (Vortex would never show the nxm dialog for it). Vortex's
  // live states are init/started/finalizing/redirect/finished.
  const have = (existing?.items ?? []).some(
    (d) => d.nexusFileId === fileId && ACTIVE_VORTEX_DOWNLOAD_STATES.has(String(d.state ?? '')),
  );
  if (!have) {
    try {
      await proxy.bridge('vortex_download_nxm', { game: domain, modId, fileId });
    } catch {
      return null;
    }
  }
  let localPath: string | null = null;
  let fileMd5: string | null = null;
  for (let i = 0; i < 150; i++) {
    const res = (await proxy
      .bridge('vortex_downloads', { gameId: domain, limit: 500 })
      .catch(() => null)) as
      | { items?: Array<{ nexusFileId?: number; state?: string; path?: string | null; md5?: string | null }> }
      | null;
    const hit = (res?.items ?? []).find((d) => d.nexusFileId === fileId && d.state === 'finished');
    if (hit) {
      localPath = hit.path ?? null;
      fileMd5 = hit.md5 ?? null;
      if (localPath && !isAbsolute(localPath)) {
        const rootRes = (await proxy
          .bridge('vortex_download_root', {})
          .catch(() => null)) as { root?: string | { path?: string } } | null;
        const root = typeof rootRes?.root === 'string' ? rootRes.root : rootRes?.root?.path;
        if (root) {
          const perGame = join(root, domain, localPath);
          const atRoot = join(root, localPath);
          localPath = existsSync(perGame) ? perGame : atRoot;
        }
      }
      break;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  if (!localPath) return null;
  const destDir = destination ? resolve(destination) : process.cwd();
  try {
    mkdirSync(destDir, { recursive: true });
  } catch {
    return null;
  }
  let filename = basename(localPath);
  filename = [...filename]
    .map((ch) => (ch.codePointAt(0)! < 0x20 || '<>:"/\\|?*'.includes(ch) ? '_' : ch))
    .join('')
    .trim()
    .replace(/^[. ]+|[. ]+$/g, '');
  if (!filename) filename = `${domain}_mod${modId}_file${fileId}.bin`;
  // Windows reserved device names (CON, NUL, COM1...) are not creatable.
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(filename)) filename = `_${filename}`;
  const outPath = resolve(join(destDir, filename));
  const rel = relative(destDir, outPath);
  if (rel.startsWith('..') || rel === '') {
    throw new NexusApiError(`filename '${filename}' escapes the destination directory.`);
  }
  let src: Buffer;
  try {
    src = readFileSync(localPath);
  } catch {
    // Stale Vortex record: let the caller fall back to the HTTP path.
    return null;
  }
  if (src.length > maxBytes) {
    throw new NexusApiError(`file exceeded max_bytes=${maxBytes}; nothing was copied.`);
  }
  const md5 = createHash('md5').update(src).digest('hex');
  if (fileMd5 !== null && md5 !== fileMd5.toLowerCase()) {
    throw new NexusApiError(`vortex download md5 mismatch: ${md5} != ${fileMd5}`);
  }
  const existed = existsSync(outPath);
  const tmpPath = join(destDir, `.${filename}.${process.pid}.part`);
  writeFileSync(tmpPath, src);
  renameSync(tmpPath, outPath);
  return JSON.stringify({
    file: outPath,
    bytes: src.length,
    md5,
    sha256: createHash('sha256').update(src).digest('hex'),
    verified: fileMd5 !== null,
    verified_note:
      fileMd5 === null ? 'no expected hash from Vortex; digest computed only' : undefined,
    overwrote: existed,
    mirror: 'vortex-native',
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

  // Formerly pending (24): custom-variable GraphQL, inline tags, multi-step,
  // and web-scrape/attachment tools ported from the Python implementation.
  nexus_get_file_hashes: getFileHashes,
  nexus_get_legacy_mods: getLegacyMods,
  nexus_search_media: searchMedia,
  nexus_create_message: createMessage,
  nexus_create_collection: createCollection,
  nexus_create_or_update_revision: createOrUpdateRevision,
  nexus_create_tag: async (client, args) => gqlCall(client, tagMutation(args, false), {}),
  nexus_update_tag: async (client, args) => gqlCall(client, tagMutation(args, true), {}),
  nexus_reorder_pinned_comments: reorderPinnedComments,
  nexus_track_app_metric: trackAppMetric,
  nexus_upload_attachment: uploadAttachment,
  nexus_get_mods_batch: getModsBatch,
  nexus_get_mod_endorsers: getModEndorsers,
  nexus_get_categories: getCategories,
  nexus_search_comments: searchComments,
  nexus_create_comment: createComment,
  nexus_get_files_by_uid: getFilesByUid,
  nexus_ignore_user: async (client, args) => ignoreUser(client, args, false),
  nexus_unignore_user: async (client, args) => ignoreUser(client, args, true),
  nexus_scrape_page: scrapePage,
  nexus_scrape_mod_page: scrapeModPage,
  nexus_scrape_mod_posts: scrapeModPosts,
  nexus_get_mod_posts: getModPosts,
  nexus_find_unreplied_comments: findUnrepliedComments,
};
