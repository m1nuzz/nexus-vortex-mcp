import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/** Error carrying an HTTP status (when the failure came from an HTTP response). */
export class NexusApiError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = 'NexusApiError';
    this.status = status;
  }
}

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export const OAUTH_AUTHORIZE_URL = 'https://users.nexusmods.com/oauth/authorize';
export const OAUTH_TOKEN_URL = 'https://users.nexusmods.com/oauth/token';
const REFRESH_MARGIN_SEC = 60;

export interface OAuthTokens {
  access_token: string;
  refresh_token?: string | null;
  token_type?: string;
  scope?: string | null;
  created_at?: number;
  expires_at: number;
}

export interface PendingLogin {
  verifier: string;
  state: string;
  redirect_uri: string;
  scope: string;
}

/** PKCE S256 pair (verifier >= 43 chars per RFC 7636). */
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export class OAuthStore {
  pending: PendingLogin | null = null;
  private refreshInFlight: Promise<OAuthTokens | null> | null = null;

  constructor(
    private readonly fetchFn: FetchFn,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  clientId(): string {
    return (this.env.NEXUS_OAUTH_CLIENT_ID ?? '').trim();
  }
  clientSecret(): string {
    return (this.env.NEXUS_OAUTH_CLIENT_SECRET ?? '').trim();
  }
  redirectUri(): string {
    return (this.env.NEXUS_OAUTH_REDIRECT_URI ?? '').trim() || 'http://localhost/callback';
  }
  tokenFile(): string {
    const override = (this.env.NEXUS_OAUTH_TOKEN_FILE ?? '').trim();
    return override ? override : join(homedir(), '.nexus-mcp', 'oauth-tokens.json');
  }

  load(): OAuthTokens | null {
    try {
      return JSON.parse(readFileSync(this.tokenFile(), 'utf8')) as OAuthTokens;
    } catch {
      return null;
    }
  }

  save(tokens: OAuthTokens): void {
    const path = this.tokenFile();
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(tokens, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, path);
  }

  clear(): void {
    try {
      if (existsSync(this.tokenFile())) unlinkSync(this.tokenFile());
    } catch { /* already gone */ }
  }

  async tokenRequest(form: Record<string, string>): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await this.fetchFn(OAUTH_TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams(form).toString(),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (e) {
      throw new NexusApiError(`OAuth token request failed: network error (${e instanceof Error ? e.message : String(e)})`);
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new NexusApiError(
        `OAuth token endpoint returned HTTP ${response.status} with a non-JSON body.`, response.status);
    }
    const rec = (body ?? {}) as Record<string, unknown>;
    if (response.status !== 200 || 'error' in rec) {
      const detail = (rec.error_description as string) || (rec.error as string) || `HTTP ${response.status}`;
      throw new NexusApiError(`OAuth token request failed: ${detail}`, response.status);
    }
    return rec;
  }

  tokensFromReply(reply: Record<string, unknown>): OAuthTokens {
    const expiresIn = Number(reply.expires_in ?? 21600) || 21600;
    const nowSec = Math.floor(Date.now() / 1000);
    return {
      access_token: String(reply.access_token),
      refresh_token: (reply.refresh_token as string | null) ?? null,
      token_type: (reply.token_type as string) ?? 'Bearer',
      scope: (reply.scope as string | null) ?? null,
      created_at: Number(reply.created_at ?? nowSec),
      expires_at: nowSec + expiresIn - REFRESH_MARGIN_SEC,
    };
  }

  /**
   * Refresh the access token (single-flight). Returns null only on 4xx
   * revocation (tokens cleared); transient failures throw so a flaky
   * connection can never log the user out.
   */
  async refresh(tokens: OAuthTokens): Promise<OAuthTokens | null> {
    if (this.refreshInFlight) return this.refreshInFlight;
    this.refreshInFlight = (async () => {
      try {
        const fresh = this.load();
        const nowSec = Math.floor(Date.now() / 1000);
        if (fresh && fresh !== tokens && fresh.expires_at > nowSec && fresh.access_token) return fresh;
        if (!tokens.refresh_token) return null;
        const form: Record<string, string> = {
          grant_type: 'refresh_token',
          refresh_token: tokens.refresh_token,
          client_id: this.clientId(),
        };
        if (this.clientSecret()) form.client_secret = this.clientSecret();
        let reply: Record<string, unknown>;
        try {
          reply = await this.tokenRequest(form);
        } catch (e) {
          if (e instanceof NexusApiError && e.status !== undefined && e.status >= 400 && e.status < 500) {
            this.clear();
            return null;
          }
          throw e;
        }
        const next = this.tokensFromReply(reply);
        this.save(next);
        return next;
      } finally {
        this.refreshInFlight = null;
      }
    })();
    return this.refreshInFlight;
  }

  /** Per-request auth headers: OAuth Bearer when valid (auto-refresh), else apikey. */
  async authHeaders(): Promise<Record<string, string>> {
    const tokens = this.load();
    const nowSec = Math.floor(Date.now() / 1000);
    if (tokens?.access_token) {
      if (tokens.expires_at > nowSec) return { authorization: `Bearer ${tokens.access_token}` };
      const refreshed = await this.refresh(tokens);
      if (refreshed) return { authorization: `Bearer ${refreshed.access_token}` };
    }
    const apiKey = (this.env.NEXUS_API_KEY ?? '').trim();
    if (!apiKey) {
      throw new NexusApiError(
        'No authentication available: NEXUS_API_KEY is not set and there is no valid OAuth token. ' +
        'Set NEXUS_API_KEY or run nexus_oauth_login.');
    }
    return { apikey: apiKey };
  }
}
