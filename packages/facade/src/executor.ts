import { NexusApiError, checkDomain, type NexusClient } from './nexus-client.js';
import { GAME_ID_QUERY, type ToolEntry, type ValueSpec } from './types.js';

type Args = Record<string, unknown>;

export function applyTransform(value: unknown, transform?: string): unknown {
  if (value === null || value === undefined) return value;
  switch (transform) {
    case 'str': return String(value);
    case 'lower': return String(value).toLowerCase();
    case 'upper': return String(value).toUpperCase();
    case 'strip': return String(value).trim();
    case 'strList': return Array.isArray(value) ? value.map((v) => String(v)) : value;
    default: return value;
  }
}

export function resolveSpec(spec: ValueSpec, args: Args, locals: Record<string, unknown> = {}): unknown {
  if ('const' in spec) return spec.const;
  if ('prop' in spec) return applyTransform(args[spec.prop], spec.transform);
  if ('local' in spec) return locals[spec.local];
  if ('list' in spec) return spec.list.map((s) => resolveSpec(s, args, locals));
  if ('dict' in spec) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(spec.dict)) out[k] = resolveSpec(v, args, locals);
    return out;
  }
  return undefined;
}

export function resolveRecord(
  specs: Record<string, ValueSpec> | undefined,
  args: Args,
  locals: Record<string, unknown> = {},
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, spec] of Object.entries(specs ?? {})) out[k] = resolveSpec(spec, args, locals);
  return out;
}

/** GraphQL inline literal (mirrors Python _qlit: json.dumps). */
export function gqlLiteral(value: unknown): string {
  return JSON.stringify(value);
}

function applyPage(payload: unknown, rl: Record<string, string>, pageRoot?: string): string {
  if (pageRoot && payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const page = (payload as Record<string, unknown>)[pageRoot];
    if (page && typeof page === 'object' && 'totalCount' in (page as Record<string, unknown>)) {
      const nodes = (page as { nodes?: unknown[] }).nodes ?? [];
      return JSON.stringify({ ...(page as Record<string, unknown>), nodes, _returned: nodes.length, _rl: rl });
    }
  }
  return JSON.stringify(
    payload && typeof payload === 'object' && !Array.isArray(payload)
      ? { ...(payload as Record<string, unknown>), _rl: rl }
      : { result: payload, _rl: rl });
}

export async function executeDescriptor(client: NexusClient, entry: ToolEntry, args: Args): Promise<string> {
  if (entry.checkDomain && typeof args.domain_name === 'string' && args.domain_name.length > 0) {
    const err = checkDomain(args.domain_name);
    if (err) throw new NexusApiError(err);
  }
  switch (entry.kind) {
    case 'rest': {
      const path = (entry.path ?? '').replace(/\{(\w+)\}/g, (_m, prop: string) =>
        encodeURIComponent(String(args[prop] ?? '')));
      const params = resolveRecord(entry.params, args);
      const data = resolveRecord(entry.data, args);
      const { payload, rl } = await client.request(entry.method ?? 'GET', path, {
        params: Object.keys(params).length ? params : undefined,
        data: Object.keys(data).length ? data : undefined,
      });
      return client.dump(payload, rl);
    }
    case 'graphql': {
      const variables = resolveRecord(entry.variables, args);
      const { payload, rl } = await client.graphql(entry.query ?? '', variables);
      return applyPage(payload, rl, entry.pageRoot);
    }
    case 'graphqlInline': {
      const parts: string[] = [];
      for (const a of entry.args ?? []) {
        const v = args[a.prop];
        if (v === null || v === undefined) continue;
        parts.push(`${a.gql}: ${gqlLiteral(v)}`);
      }
      const query = `${entry.prefix ?? ''}${parts.join(', ')}${entry.suffix ?? ''}`;
      const { payload, rl } = await client.graphql(query, {});
      return client.dump(payload, rl);
    }
    case 'graphqlGameId': {
      const domainProp = entry.domainProp ?? 'domain_name';
      const domain = args[domainProp];
      let gameId: unknown = null;
      if (typeof domain === 'string' && domain.length > 0) {
        const looked = await client.graphql(GAME_ID_QUERY, { domain });
        const data = looked.payload as { game?: { id?: unknown } } | null;
        gameId = data?.game?.id ?? null;
        if (gameId === null && !entry.domainOptional) {
          throw new NexusApiError(`Unknown domain_name '${domain}' (game lookup returned no id).`);
        }
      } else if (!entry.domainOptional) {
        throw new NexusApiError(`Unknown domain_name '${String(domain)}' (game lookup returned no id).`);
      }
      const variables = resolveRecord(entry.variables, args);
      variables[entry.gameIdVar ?? 'gameId'] = gameId;
      const { payload, rl } = await client.graphql(entry.query ?? '', variables);
      return applyPage(payload, rl, entry.pageRoot);
    }
    default:
      throw new NexusApiError(`Tool "${entry.name}" has no executable dispatch (${entry.kind}).`);
  }
}
