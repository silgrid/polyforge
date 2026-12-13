import { GoRawJSON } from '@polyforge/kernel';
import { type GoType } from '../../../contract/index.ts';
import { trimSpace } from '../request.ts';
import { ERROR_CODES, OrderedObject, decode, parseOrdered } from '@polyforge/contract/host';
import { diagnosticString, PfError } from '@polyforge/kernel';

/** Every decoded string with its invalid UTF-8 (a lone surrogate of the lossless Go string) as U+FFFD; RawMessage kept. */
function wellFormed(v: unknown): unknown {
  if (typeof v === 'string') return v.toWellFormed();
  if (v instanceof GoRawJSON || v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(wellFormed);
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) out[k] = wellFormed(x);
  return out;
}

/**
 * Go decodeArgs: raw (the call's args, "" = none) strictly into t, or a PfError DAEMON-400 "the call's args: …"
 * — the refusal the caller answers.
 */
export function decodeArgs<T>(t: GoType<T>, raw: GoRawJSON | undefined): T {
  let text = raw?.text ?? '';
  if (trimSpace(text) === '') text = '{}';
  return wellFormed(decodeChecked(t, text, true, "the call's args: ")) as T;
}

function decodeChecked<T>(t: GoType<T>, text: string, strict: boolean, prefix: string): T {
  let parsed: unknown;
  try {
    parsed = parseOrdered(text);
  } catch (e) {
    throw new PfError(ERROR_CODES.ErrDaemonBadInput, prefix + (e as Error).message);
  }
  const defect = check(t, parsed, { struct: null, fields: [] }, strict);
  if (defect !== null) throw new PfError(ERROR_CODES.ErrDaemonBadInput, prefix + defect);
  let v: T;
  try {
    v = decode(t, text);
  } catch (e) {
    throw new PfError(ERROR_CODES.ErrDaemonBadInput, prefix + (e as Error).message);
  }
  // a JSON null leaves Go's zero struct
  return (v ?? {}) as T;
}

interface Ctx {
  struct: GoType | null;
  fields: string[];
}

/** reflect.Type.String() of a descriptor. */
function typeName(t: GoType): string {
  switch (t.kind) {
    case 'float':
      return 'float64';
    case 'slice':
      return '[]' + typeName(t.elem!);
    case 'map':
      return 'map[string]' + typeName(t.elem!);
    case 'ptr':
      return '*' + typeName(t.elem!);
    case 'any':
      return 'interface {}';
    case 'raw':
      return 'json.RawMessage';
    case 'struct':
      return t.name ?? '';
    default:
      return t.kind;
  }
}

/** reflect.Type.Name(): a struct's name without its package ("" for an anonymous struct). */
function structName(t: GoType): string {
  const n = t.name ?? '';
  return n.slice(n.lastIndexOf('.') + 1);
}

/** UnmarshalTypeError.Value of a parsed JSON value. */
function kindWord(v: unknown): string {
  if (typeof v === 'string') return 'string';
  if (typeof v === 'boolean') return 'bool';
  if (Array.isArray(v)) return 'array';
  if (v instanceof OrderedObject) return 'object';
  return 'number';
}

function typeError(value: string, t: GoType, ctx: Ctx): string {
  // the pointer's element is the type the value is decoded into (Go names it, not the pointer)
  const into = t.kind === 'ptr' ? t.elem! : t;
  if (ctx.struct !== null) return `json: cannot unmarshal ${value} into Go struct field ${structName(ctx.struct)}.${ctx.fields.join('.')} of type ${typeName(into)}`;
  return `json: cannot unmarshal ${value} into Go value of type ${typeName(into)}`;
}

/** encoding/json's case-insensitive field match (ASCII fold, the span the wire's field names use). */
function fold(s: string): string {
  return s.toLowerCase();
}

/** The first defect of v against t in document order (null = none). */
function check(t: GoType, v: unknown, ctx: Ctx, strict: boolean): string | null {
  if (v === null) return null;
  switch (t.kind) {
    case 'ptr':
      return check(t.elem!, v, ctx, strict);
    case 'any':
    case 'raw':
      return null;
    case 'string':
      return typeof v === 'string' ? null : typeError(kindWord(v), t, ctx);
    case 'bool':
      return typeof v === 'boolean' ? null : typeError(kindWord(v), t, ctx);
    case 'int':
    case 'uint':
      if (typeof v === 'number' && !Number.isInteger(v)) return typeError('number ' + String(v), t, ctx);
      return typeof v === 'number' || typeof v === 'bigint' ? null : typeError(kindWord(v), t, ctx);
    case 'float':
      return typeof v === 'number' || typeof v === 'bigint' ? null : typeError(kindWord(v), t, ctx);
    case 'slice':
      if (!Array.isArray(v)) return typeError(kindWord(v), t, ctx);
      for (const x of v) {
        const e = check(t.elem!, x, ctx, strict);
        if (e !== null) return e;
      }
      return null;
    case 'map':
      if (!(v instanceof OrderedObject)) return typeError(kindWord(v), t, ctx);
      for (const [, x] of v.entries) {
        const e = check(t.elem!, x, ctx, strict);
        if (e !== null) return e;
      }
      return null;
    case 'struct': {
      if (!(v instanceof OrderedObject)) return typeError(kindWord(v), t, ctx);
      const fields = t.fields!();
      for (const [k, x] of v.entries) {
        const f = fields.find((g) => g.name === k) ?? fields.find((g) => fold(g.name) === fold(k));
        if (f === undefined) {
          if (strict) return `json: unknown field ${diagnosticString(k)}`;
          continue;
        }
        const e = check(f.type, x, { struct: t, fields: [...ctx.fields, f.name] }, strict);
        if (e !== null) return e;
      }
      return null;
    }
  }
  return null;
}
