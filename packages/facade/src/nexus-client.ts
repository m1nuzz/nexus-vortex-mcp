import { NexusApiError, OAuthStore, type FetchFn } from './oauth.js';

export { NexusApiError } from './oauth.js';
export type { FetchFn } from './oauth.js';

const API_BASE = 'https://api.nexusmods.com';
const GRAPHQL_PATH = '/v2/graphql';
const APP_NAME = 'nexus-vortex-mcp';
const APP_VERSION = '0.1.0';

const RL_HEADERS = [
  'X-RL-Hourly-Limit', 'X-RL-Hourly-Remaining', 'X-RL-Hourly-Reset',
  'X-RL-Daily-Limit', 'X-RL-Daily-Remaining', 'X-RL-Daily-Reset',
];
const CACHE_MAX = 512;
const GRAPHQL_TTL = 60;
const RETRY_AFTER_MAX_WAIT = 30;
const GRAPHQL_NO_CACHE_SUBSTRINGS = [
  'preferences', 'userDonationPreferences', 'blockedTags', 'favouriteGames',
  'ignoredUsers', 'currentWarnings', 'transactions', 'uploads', 'applications',
  'ageVerificationInfo', 'privateMessageUrl', 'optedInMods', 'userMonthly',
  'requestMediaUploadUrl', 'collectionRevisionUploadUrl', 'startAgeVerification',
];

const DOMAIN_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Returns an error message for an invalid domain slug, or null when valid/absent. */
export function checkDomain(domain: unknown): string | null {
  if (domain === null || domain === undefined) return null;
  if (typeof domain === 'string' && DOMAIN_RE.test(domain)) return null;
  return `invalid domain_name "${String(domain)}" - pass the lowercase URL slug ` +
    `(e.g. 'skyrimspecialedition', 'forzahorizon6'), not the display name; ` +
    `resolve unknown games with nexus_resolve_domain or nexus_get_games.`;
}

function statusHint(status: number, path = ''): string {
  const hints: Record<number, string> = {
    400: 'Bad request: check parameter formats.',
    401: 'Invalid/missing credentials. Check NEXUS_API_KEY or refresh OAuth.',
    403: 'Not permitted.',
    404: "Not found. Check domain_name (lowercase slug, e.g. 'forzahorizon6') and mod_id/file_id.",
    410: 'Download link expired: request a fresh .nxm link from Nexus.',
    422: 'Unprocessable request: check parameter formats.',
  };
  let hint = hints[status] ?? '';
  if (path.includes('download_link.json') && (status === 400 || status === 403)) {
    hint = "For download_link.json the 'key'/'expires' query params must come from a .nxm link " +
      `(unless premium, which may omit them). ${hint}`;
  }
  return hint;
}

function ttlFor(path: string): number {
  if (path === '/v1/games.json') return 3600;
  if (/^\/v1\/games\/[^/]+\.json$/.test(path)) return 3600;
  if (path.includes('/user')) return 0;
  if (path.includes('download_link')) return 0;
  if (path.includes('/mods/') || path.includes('/files/')) return 300;
  return 0;
}

function graphqlTtlFor(query: string): number {
  return GRAPHQL_NO_CACHE_SUBSTRINGS.some((s) => query.includes(s)) ? 0 : GRAPHQL_TTL;
}

function cacheKey(method: string, path: string, params: unknown, data: unknown): string {
  const clean = (v: unknown): unknown => {
    if (v === undefined) return null;
    if (Array.isArray(v)) return v.map(clean);
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, val]) => [k, clean(val)]));
    }
    return v;
  };
  return JSON.stringify([method, path, clean(params ?? {}), clean(data ?? {})]);
}

export interface ClientResponse {
  payload: unknown;
  rl: Record<string, string>;
}

export class NexusClient {
  readonly oauth: OAuthStore;
  private readonly fetchFn: FetchFn;
  private readonly env: NodeJS.ProcessEnv;
  private readonly cache = new Map<string, { expiresAt: number; value: ClientResponse }>();

  constructor(opts: { fetchFn?: FetchFn; env?: NodeJS.ProcessEnv } = {}) {
    this.fetchFn = opts.fetchFn ?? ((url, init) => fetch(url, init));
    this.env = opts.env ?? process.env;
    this.oauth = new OAuthStore(this.fetchFn, this.env);
  }

  clearCache(): void {
    this.cache.clear();
  }

  /** Fetch via the configured fetch function without Nexus auth headers (CDN downloads). */
  fetchRaw(url: string, init?: RequestInit): Promise<Response> {
    return this.fetchFn(url, init);
  }

  private pruneCache(): void {
    const now = Date.now();
    for (const [k, v] of this.cache) if (v.expiresAt <= now) this.cache.delete(k);
    while (this.cache.size >= CACHE_MAX) {
      const oldest = this.cache.keys().next().value as string;
      this.cache.delete(oldest);
    }
  }

  private rlSnapshot(response: Response): Record<string, string> {
    const rl: Record<string, string> = {};
    for (const name of RL_HEADERS) {
      const v = response.headers.get(name);
      if (v !== null && v !== undefined) rl[name.toLowerCase()] = v;
    }
    return rl;
  }

  private retryAfterSeconds(response: Response): number | null {
    const raw = response.headers.get('retry-after');
    if (raw === null) return null;
    const n = Number(raw.trim());
    return Number.isFinite(n) && n >= 0 ? n : null;
  }

  /** Compact JSON serialization with a rate-limit snapshot (agent token budget). */
  dump(payload: unknown, rl: Record<string, string>): string {
    const body = payload && typeof payload === 'object' && !Array.isArray(payload)
      ? { ...(payload as Record<string, unknown>), _rl: rl }
      : { result: payload, _rl: rl };
    return JSON.stringify(body);
  }

  async request(
    method: string,
    path: string,
    opts: { params?: Record<string, unknown>; data?: Record<string, unknown> } = {},
  ): Promise<ClientResponse> {
    const key = cacheKey(method, path, opts.params, opts.data);
    const ttl = method.toUpperCase() === 'GET' ? ttlFor(path) : 0;
    if (ttl > 0) {
      const hit = this.cache.get(key);
      if (hit && hit.expiresAt > Date.now()) return hit.value;
    }
    const result = await this.sendRequest(method, path, opts);
    if (ttl > 0) {
      this.pruneCache();
      this.cache.set(key, { expiresAt: Date.now() + ttl * 1000, value: result });
    }
    return result;
  }

  private async sendOnce(method: string, path: string, opts: { params?: Record<string, unknown>; data?: Record<string, unknown> }): Promise<Response> {
    let url = `${API_BASE}${path}`;
    if (opts.params) {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(opts.params)) {
        if (v === undefined || v === null) continue;
        qs.append(k, String(v));
      }
      const s = qs.toString();
      if (s) url += `?${s}`;
    }
    const headers: Record<string, string> = {
      'user-agent': `${APP_NAME}/${APP_VERSION} (${process.platform}; Node)`,
      'application-name': APP_NAME,
      'application-version': APP_VERSION,
      accept: 'application/json',
      ...(await this.oauth.authHeaders()),
    };
    const init: RequestInit = { method: method.toUpperCase(), headers, signal: AbortSignal.timeout(30_000) };
    if (opts.data && Object.keys(opts.data).length > 0) {
      const form = new URLSearchParams();
      for (const [k, v] of Object.entries(opts.data)) {
        if (v === undefined || v === null) continue;
        form.append(k, String(v));
      }
      init.body = form.toString();
      headers['content-type'] = 'application/x-www-form-urlencoded';
    }
    try {
      return await this.fetchFn(url, init);
    } catch (e) {
      const name = e instanceof Error ? e.name : 'Error';
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw new NexusApiError('Request timed out after 30s. Try again.');
      }
      throw new NexusApiError(`Network error: ${name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private async sendRequest(method: string, path: string, opts: { params?: Record<string, unknown>; data?: Record<string, unknown> }): Promise<ClientResponse> {
    let response = await this.sendOnce(method, path, opts);
    if (response.status === 429) {
      const wait = this.retryAfterSeconds(response);
      if (wait !== null && wait <= RETRY_AFTER_MAX_WAIT) {
        await new Promise((r) => setTimeout(r, wait * 1000));
        response = await this.sendOnce(method, path, opts);
      }
    }
    const rl = this.rlSnapshot(response);
    if (response.status === 202) {
      throw new NexusApiError(
        'API returned 202 (accepted, not processed in time). Treat as timeout: ' +
        'side effect may or may not have applied — re-check resource state.');
    }
    if (response.status === 429) {
      const wait = this.retryAfterSeconds(response);
      const waitNote = wait !== null ? ` Server asked to retry after ${wait}s.` : '';
      const quota = Object.keys(rl).length > 0 ? JSON.stringify(rl) : 'unknown';
      throw new NexusApiError(`Rate limit exceeded (quota or >30 rps).${waitNote} Quota left: ${quota}. Wait for the reset window before retrying.`);
    }
    if (response.status >= 400) {
      let detail = '';
      try {
        const body = await response.json() as { message?: unknown };
        if (body && typeof body === 'object' && typeof body.message === 'string' && body.message) {
          detail = ` API says: ${body.message}`;
        }
      } catch { /* non-JSON error body */ }
      throw new NexusApiError(`API error ${response.status}${detail}. ${statusHint(response.status, path)}`.trim());
    }
    try {
      return { payload: await response.json(), rl };
    } catch {
      throw new NexusApiError('API returned a non-JSON (HTML) response: likely a firewall/CDN error page. Retry.');
    }
  }

  async graphql(query: string, variables: Record<string, unknown> = {}): Promise<ClientResponse> {
    const cleanVars: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(variables)) cleanVars[k] = v === undefined ? null : v;
    const isMutation = query.trimStart().startsWith('mutation');
    const ttl = isMutation ? 0 : graphqlTtlFor(query);
    const key = ttl > 0 ? cacheKey('POST', GRAPHQL_PATH, null, { query, variables: cleanVars }) : null;
    if (key) {
      const hit = this.cache.get(key);
      if (hit && hit.expiresAt > Date.now()) return hit.value;
    }
    let response: Response;
    try {
      response = await this.fetchFn(`${API_BASE}${GRAPHQL_PATH}`, {
        method: 'POST',
        headers: {
          'user-agent': `${APP_NAME}/${APP_VERSION} (${process.platform}; Node)`,
          'application-name': APP_NAME,
          'application-version': APP_VERSION,
          accept: 'application/json',
          'content-type': 'application/json',
          ...(await this.oauth.authHeaders()),
        },
        body: JSON.stringify({ query, variables: cleanVars }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (e) {
      const name = e instanceof Error ? e.name : 'Error';
      if (name === 'TimeoutError' || name === 'AbortError') throw new NexusApiError('Request timed out after 30s. Try again.');
      throw new NexusApiError(`Network error: ${name}: ${e instanceof Error ? e.message : String(e)}`);
    }
    const rl = this.rlSnapshot(response);
    if (response.status >= 400) {
      let detail = '';
      try {
        const body = await response.json() as Record<string, unknown>;
        const msg = body?.message ?? body?.error;
        if (typeof msg === 'string' && msg) detail = ` API says: ${msg}`;
        else if (body?.errors) detail = ` API says: ${JSON.stringify(body.errors)}`;
      } catch { /* ignore */ }
      throw new NexusApiError(`GraphQL error ${response.status}${detail}. ${statusHint(response.status, GRAPHQL_PATH)}`.trim());
    }
    let result: { data?: unknown; errors?: unknown };
    try {
      result = await response.json() as typeof result;
    } catch {
      throw new NexusApiError('GraphQL endpoint returned a non-JSON response: likely a firewall/CDN error page. Retry.');
    }
    if (Array.isArray(result.errors) && result.errors.length > 0) {
      const msgs = result.errors
        .map((e) => (e && typeof e === 'object' && 'message' in e ? String((e as { message?: unknown }).message) : String(e)))
        .join('; ');
      throw new NexusApiError(`GraphQL query failed: ${msgs || JSON.stringify(result.errors)}`);
    }
    const value: ClientResponse = { payload: result.data ?? null, rl };
    if (key) {
      this.pruneCache();
      this.cache.set(key, { expiresAt: Date.now() + ttl * 1000, value });
    }
    return value;
  }
}
