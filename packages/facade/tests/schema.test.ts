import { describe, expect, it } from 'vitest';
import { buildToolSchema } from '../src/schema.js';
import { TOOLS } from '../src/server.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function sampleValue(propName: string, schema: any): unknown {
  if (Array.isArray(schema?.enum) && schema.enum.length > 0) return schema.enum[0];
  const variants = schema?.anyOf ?? schema?.oneOf;
  if (Array.isArray(variants)) {
    const nonNull = variants.filter((v) => v?.type !== 'null');
    if (nonNull.length > 0) return sampleValue(propName, nonNull[0]);
  }
  switch (schema?.type) {
    case 'integer':
    case 'number':
      return typeof schema?.minimum === 'number' ? schema.minimum : 1;
    case 'boolean':
      return true;
    case 'array':
      return [];
    case 'object':
      return {};
    case 'string':
    default: {
      const min = typeof schema?.minLength === 'number' ? schema.minLength : 1;
      if (propName.toLowerCase().includes('md5')) return 'a'.repeat(Math.max(32, min));
      return 'x'.repeat(Math.max(1, min));
    }
  }
}

describe('generated zod schemas (contract)', () => {
  it('accepts a golden valid input for every one of the 140 tools', () => {
    expect(TOOLS.length).toBe(140);
    for (const tool of TOOLS) {
      const schema = tool.inputSchema ?? {};
      const props = (schema.properties ?? {}) as Record<string, unknown>;
      const required = new Set<string>(Array.isArray(schema.required) ? schema.required : []);
      const golden: Record<string, unknown> = {};
      for (const name of required) golden[name] = sampleValue(name, props[name]);
      const zodSchema = buildToolSchema(tool);
      expect(() => zodSchema.parse(golden), `${tool.name}: ${JSON.stringify(golden)}`).not.toThrow();
    }
  });

  it('rejects wrong types for required fields', () => {
    const getMod = TOOLS.find((t) => t.name === 'nexus_get_mod')!;
    const s = buildToolSchema(getMod);
    expect(() => s.parse({ domain_name: 42, mod_id: 1 })).toThrow();
    expect(() => s.parse({ domain_name: 'skyrimse', mod_id: 'one' })).toThrow();
    expect(() => s.parse({ domain_name: 'skyrimse' })).toThrow();
    expect(s.parse({ domain_name: 'skyrimse', mod_id: 1 })).toEqual({ domain_name: 'skyrimse', mod_id: 1 });
  });

  it('enforces string length constraints (md5)', () => {
    const md5 = TOOLS.find((t) => t.name === 'nexus_search_by_md5')!;
    const s = buildToolSchema(md5);
    expect(() => s.parse({ domain_name: 'skyrimse', md5_hash: 'abc' })).toThrow();
    expect(() => s.parse({ domain_name: 'skyrimse', md5_hash: 'a'.repeat(32) })).not.toThrow();
  });

  it('enforces enum constraints and applies defaults', () => {
    const search = TOOLS.find((t) => t.name === 'nexus_search_mods')!;
    const s = buildToolSchema(search);
    expect(() => s.parse({ sort: 'bogus' })).toThrow();
    const parsed = s.parse({}) as Record<string, unknown>;
    expect(parsed.sort).toBe('endorsements');
    expect(parsed.direction).toBe('DESC');
    expect(parsed.count).toBe(20);
  });
});
