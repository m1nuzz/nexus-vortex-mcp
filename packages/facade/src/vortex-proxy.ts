import { z } from 'zod';
import type { FetchFn } from './oauth.js';

/**
 * Proxy tools forwarding to the Vortex extension MCP endpoint
 * (stateless Streamable HTTP, default http://127.0.0.1:3701/mcp).
 * The facade only talks HTTP to the extension; it never imports GPL code.
 */

export class VortexUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VortexUnavailableError';
  }
}

const id = z.string().min(1).max(200);
const page = {
  limit: z.number().int().positive().max(500).optional(),
};

export interface VortexToolDef {
  name: string;
  description: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  schema: any;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
  /** Extension tool to call, or a special handler name. */
  target: string;
  mapArgs?: (args: Record<string, unknown>) => Record<string, unknown>;
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

export const VORTEX_TOOLS: VortexToolDef[] = [
  {
    name: 'vortex_status',
    description:
      'Check that the Vortex extension MCP endpoint is reachable and summarize its discovered API surface. ' +
      'Returns a clear error (never crashes) when Vortex or the extension is not running.',
    schema: z.object({}),
    annotations: READ_ONLY,
    target: 'vortex_describe',
  },
  {
    name: 'vortex_list_profiles',
    description: 'List Vortex profiles via the Vortex extension (optionally filtered by Vortex game id).',
    schema: z.object({ gameId: id.optional().describe('Vortex game id; omit for all games') }),
    annotations: READ_ONLY,
    target: 'list_profiles',
  },
  {
    name: 'vortex_list_mods',
    description: 'List mods for a Vortex game (defaults to the active game) with enabled state for the active profile.',
    schema: z.object({
      gameId: id.optional().describe('Vortex game id; defaults to the active game'),
      enabledOnly: z.boolean().optional().describe('Only include currently-enabled mods'),
      nameFilter: z.string().optional().describe('Case-insensitive substring match on mod name'),
      ...page,
    }),
    annotations: READ_ONLY,
    target: 'list_mods',
  },
  {
    name: 'vortex_list_load_order',
    description: 'List the current plugin load order (.esp/.esm/.esl) for plugin-based games, sorted by index.',
    schema: z.object({}),
    annotations: READ_ONLY,
    target: 'list_load_order',
  },
  {
    name: 'vortex_list_file_conflicts',
    description: 'List files provided by more than one currently-enabled mod (file conflicts) in the active/given game.',
    schema: z.object({
      gameId: id.optional().describe('Vortex game id; defaults to the active game'),
      nameFilter: z.string().optional().describe('Case-insensitive substring match on the conflicting file path'),
      ...page,
    }),
    annotations: READ_ONLY,
    target: 'list_file_conflicts',
  },
  {
    name: 'vortex_list_mod_rules',
    description: 'List a mod\'s dependency/conflict rules (before/after/requires/conflicts), resolving target mod names.',
    schema: z.object({
      modId: id.describe('Vortex mod id (query vortex_list_mods to find one)'),
      gameId: id.optional().describe('Vortex game id; defaults to the active game'),
    }),
    annotations: READ_ONLY,
    target: 'list_mod_rules',
  },
  {
    name: 'vortex_set_enabled',
    description:
      'Enable or disable an installed mod in a Vortex profile via vortex_dispatch (setModEnabled). ' +
      'Requires the extension write tier (VORTEX_MCP_TOKEN set). Returns the dispatch result.',
    schema: z.object({
      profileId: id.describe('Vortex profile id (query vortex_list_profiles)'),
      modId: id.describe('Vortex local mod id (query vortex_list_mods)'),
      enabled: z.boolean().describe('true to enable, false to disable'),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    target: 'vortex_dispatch',
    mapArgs: (a) => ({ action: 'setModEnabled', args: [a.profileId, a.modId, a.enabled] }),
  },
  {
    name: 'vortex_deploy',
    description:
      'Deploy the active Vortex profile via vortex_dispatch (deploy-mods, awaited with "__CALLBACK__"). ' +
      'Writes mod files into the game through Vortex. Requires the extension write tier (VORTEX_MCP_TOKEN set).',
    schema: z.object({
      expectedActiveProfileId: id.optional().describe('Guard: fail unless this is the active profile right now'),
      expectedActiveGameId: id.optional().describe('Guard: fail unless this is the active game right now'),
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    target: 'vortex_dispatch',
    mapArgs: (a) => ({
      action: 'deploy-mods',
      args: ['__CALLBACK__'],
      ...(a.expectedActiveProfileId ? { expectedActiveProfileId: a.expectedActiveProfileId } : {}),
      ...(a.expectedActiveGameId ? { expectedActiveGameId: a.expectedActiveGameId } : {}),
    }),
  },
  // vortex_offline_* tools are NOT proxied: they are served locally in this
  // process from a snapshot copy of Vortex state.v2 (src/vortex-offline.ts),
  // because a running Vortex holds its LevelDB lock against extension-side
  // reads. See OFFLINE_TOOLS in vortex-offline.ts.
];

export class VortexProxy {
  readonly url: string;
  private readonly token?: string;
  private readonly fetchFn: FetchFn;

  constructor(opts: { fetchFn?: FetchFn; env?: NodeJS.ProcessEnv } = {}) {
    const env = opts.env ?? process.env;
    this.fetchFn = opts.fetchFn ?? ((url, init) => fetch(url, init));
    const explicit = (env.VORTEX_MCP_URL ?? '').trim();
    if (explicit) {
      this.url = explicit;
    } else {
      const portRaw = (env.VORTEX_MCP_PORT ?? '').trim();
      const port = portRaw && Number.isInteger(Number(portRaw)) ? Number(portRaw) : 3701;
      this.url = `http://127.0.0.1:${port}/mcp`;
    }
    const token = (env.VORTEX_MCP_TOKEN ?? '').trim();
    this.token = token ? token : undefined;
  }

  /** POST to the extension's simple /rpc bridge (operation + input envelope). */
  async bridge(op: string, input: Record<string, unknown>): Promise<unknown> {
    const url = this.url.replace(/\/mcp\/?$/, '/rpc');
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ operation: op, input }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (e) {
      throw this.unavailable(e instanceof Error ? e.message : String(e));
    }
    const text = await response.text().catch(() => '');
    if (!response.ok) {
      throw this.unavailable(`HTTP ${response.status}${text ? `: ${text.slice(0, 300)}` : ''}`);
    }
    const body = JSON.parse(text) as { result?: unknown; error?: { code?: string; message?: string } };
    if (body.error) {
      throw new Error(`${body.error.code ?? 'bridge_error'}: ${body.error.message ?? ''}`);
    }
    return body.result;
  }

  private unavailable(cause: string): VortexUnavailableError {
    return new VortexUnavailableError(
      `Vortex extension unavailable at ${this.url}. Start Vortex with the nexus-vortex-mcp extension ` +
      `enabled (env VORTEX_MCP_PORT/VORTEX_MCP_URL, and VORTEX_MCP_TOKEN matching the extension for write tools). ` +
      `Cause: ${cause}`);
  }

  private async rpc(method: string, params: Record<string, unknown>, idValue: number): Promise<unknown> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    let response: Response;
    try {
      response = await this.fetchFn(this.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: idValue, method, params }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (e) {
      throw this.unavailable(e instanceof Error ? e.message : String(e));
    }
    const text = await response.text().catch(() => '');
    if (!response.ok) {
      throw this.unavailable(`HTTP ${response.status}${text ? `: ${text.slice(0, 300)}` : ''}`);
    }
    // Parse JSON or SSE (`data:` lines), picking the message for this id.
    let found: unknown = undefined;
    const candidates: string[] = [];
    const ct = response.headers.get('content-type') ?? '';
    if (ct.includes('text/event-stream') || text.includes('\ndata:') || text.startsWith('data:')) {
      for (const line of text.split(/\r?\n/)) {
        if (line.startsWith('data:')) candidates.push(line.slice(5).trim());
      }
    } else {
      candidates.push(text);
    }
    for (const c of candidates) {
      if (!c) continue;
      try {
        const parsed = JSON.parse(c) as { id?: unknown; result?: unknown; error?: unknown };
        if (parsed && typeof parsed === 'object' && (parsed.id === idValue || parsed.id === undefined)) {
          if (parsed.error) {
            const msg = (parsed.error as { message?: string }).message ?? JSON.stringify(parsed.error);
            throw this.unavailable(`JSON-RPC error: ${msg}`);
          }
          found = parsed.result;
          break;
        }
      } catch (e) {
        if (e instanceof VortexUnavailableError) throw e;
        // keep looking through SSE frames
      }
    }
    if (found === undefined && candidates.length > 0) {
      // Fall back: first parseable frame.
      for (const c of candidates) {
        try { found = (JSON.parse(c) as { result?: unknown }).result; break; } catch { /* next */ }
      }
    }
    if (found === undefined) throw this.unavailable('empty or unparseable response from the extension');
    return found;
  }

  async callTool(extensionTool: string, args: Record<string, unknown>): Promise<unknown> {
    // Stateless endpoint (fresh server per request): initialize is advisory;
    // a tools/call right after still works on the stateless transport.
    try {
      await this.rpc('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'nexus-vortex-mcp', version: '0.1.0' },
      }, 1);
    } catch { /* initialize is best-effort on the stateless transport */ }
    const result = await this.rpc('tools/call', { name: extensionTool, arguments: args }, 2);
    const res = result as { isError?: boolean; content?: { type?: string; text?: string }[] } | null;
    const texts = (res?.content ?? []).filter((c) => typeof c?.text === 'string').map((c) => c.text as string);
    const joined = texts.join('\n');
    if (res?.isError) {
      throw new VortexUnavailableError(`Vortex extension tool "${extensionTool}" failed: ${joined.slice(0, 500)}`);
    }
    if (!joined) return result;
    try {
      return JSON.parse(joined) as unknown;
    } catch {
      return joined;
    }
  }

  async call(def: VortexToolDef, args: Record<string, unknown>): Promise<unknown> {
    const extArgs = def.mapArgs ? def.mapArgs(args) : args;
    const parsed = await this.callTool(def.target, extArgs);
    if (def.name === 'vortex_status') {
      const obj = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
      const summary: Record<string, unknown> = {
        reachable: true,
        endpoint: this.url,
        keys: Object.keys(obj),
      };
      for (const k of ['actions', 'extensionApis', 'eventNames', 'apiMethods']) {
        if (Array.isArray(obj[k])) summary[`${k}Count`] = (obj[k] as unknown[]).length;
      }
      return summary;
    }
    return parsed;
  }
}
