import { z } from 'zod';
import type { ToolEntry } from './types.js';

/* eslint-disable @typescript-eslint/no-explicit-any */

type AnySchema = z.ZodTypeAny;

/** Convert one JSON-schema node to a zod schema. `required` is handled by the parent. */
function convert(schema: any): AnySchema {
  if (!schema || typeof schema !== 'object') return z.unknown();

  const variants = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(variants) && variants.length > 0) {
    const nonNull = variants.filter((v) => !(v && v.type === 'null'));
    let base: AnySchema;
    if (nonNull.length === 1) {
      base = convert(nonNull[0]);
    } else if (nonNull.length > 1) {
      base = z.union(nonNull.map((v) => convert(v)) as [AnySchema, AnySchema, ...AnySchema[]]);
    } else {
      return z.null();
    }
    return nonNull.length < variants.length ? base.nullable() : base;
  }
  if (Array.isArray(schema.allOf) && schema.allOf.length === 1) return convert(schema.allOf[0]);

  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const vals = schema.enum as unknown[];
    if (vals.every((v) => typeof v === 'string')) return z.enum(vals as [string, ...string[]]);
    return z.union(vals.map((v) => z.literal(v as never)) as unknown as [AnySchema, AnySchema, ...AnySchema[]]);
  }

  const type = Array.isArray(schema.type) ? schema.type.find((t: string) => t !== 'null') : schema.type;
  let base: AnySchema;
  switch (type) {
    case 'string': {
      let s = z.string();
      if (typeof schema.minLength === 'number') s = s.min(schema.minLength);
      if (typeof schema.maxLength === 'number') s = s.max(schema.maxLength);
      if (typeof schema.pattern === 'string') {
        try { s = s.regex(new RegExp(schema.pattern)); } catch { /* keep plain string */ }
      }
      base = s;
      break;
    }
    case 'integer': {
      let n = z.number().int();
      if (typeof schema.minimum === 'number') n = n.min(schema.minimum);
      if (typeof schema.maximum === 'number') n = n.max(schema.maximum);
      if (typeof schema.exclusiveMinimum === 'number') n = n.min(schema.exclusiveMinimum);
      base = n;
      break;
    }
    case 'number': {
      let n = z.number();
      if (typeof schema.minimum === 'number') n = n.min(schema.minimum);
      if (typeof schema.maximum === 'number') n = n.max(schema.maximum);
      base = n;
      break;
    }
    case 'boolean':
      base = z.boolean();
      break;
    case 'null':
      return z.null();
    case 'array': {
      const item = schema.items ? convert(schema.items) : z.unknown();
      let a = z.array(item);
      if (typeof schema.minItems === 'number') a = a.min(schema.minItems);
      if (typeof schema.maxItems === 'number') a = a.max(schema.maxItems);
      base = a;
      break;
    }
    case 'object': {
      const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : null;
      if (props && Object.keys(props).length > 0) {
        base = z.object(buildShape({ properties: props, required: schema.required ?? [] }));
      } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        base = z.record(z.string(), convert(schema.additionalProperties));
      } else {
        base = z.record(z.string(), z.unknown());
      }
      break;
    }
    default:
      base = z.unknown();
  }
  if (typeof schema.description === 'string' && schema.description.length > 0) {
    base = base.describe(schema.description);
  }
  return base;
}

function buildShape(schema: any): Record<string, AnySchema> {
  const props = (schema?.properties ?? {}) as Record<string, any>;
  const required = new Set<string>(Array.isArray(schema?.required) ? schema.required : []);
  const shape: Record<string, AnySchema> = {};
  for (const [key, propSchema] of Object.entries(props)) {
    let field = convert(propSchema);
    const hasDefault = propSchema && typeof propSchema === 'object' && 'default' in propSchema;
    if (required.has(key)) {
      // required field (a null default with a nullable type stays required-nullable)
    } else if (hasDefault && propSchema.default !== null && propSchema.default !== undefined) {
      field = field.default(propSchema.default);
    } else {
      field = field.optional();
    }
    shape[key] = field;
  }
  return shape;
}

/** Build the zod input schema for a registry tool from its JSON inputSchema. */
export function buildToolSchema(entry: ToolEntry): AnySchema {
  return z.object(buildShape(entry.inputSchema ?? { properties: {} }));
}
