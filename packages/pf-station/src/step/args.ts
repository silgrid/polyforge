// args.ts — a `pf step` call's args decoded as Go's decodeArgs does (polyforge#286 dev.29 E1; Go:
// internal/polyforge/daemon/stepcall.go decodeArgs): json.NewDecoder with DisallowUnknownFields into the verb's
// struct — an unknown key (at any depth) is a refusal, `json: unknown field "<key>"`, as is a value of the wrong
// JSON kind, with Go's UnmarshalTypeError text. The first defect in document order wins, as Go's saveError keeps
// the first. Empty args decode as `{}`; `null` decodes to the zero struct. The decoded strings carry U+FFFD for
// invalid UTF-8, as Go's decoder writes them (the args text is the request's lossless Go string); a RawMessage
// keeps its text.

import { GoRawJSON, OrderedObject, decode, parseOrdered, type GoType } from '@polyforge/pf-core/contract';
import { gotext } from '@polyforge/pf-core/config';
import { ERROR_CODES } from '@polyforge/pf-core/contract';
import { PfError } from '@polyforge/pf-core/errors';

/** The Go name of a descriptor's type, as reflect.Type.String() writes it. */
function typeName(t: GoType): string {
  switch (t.kind) {
    case 'string':
      return 'string';
    case 'bool':
      return 'bool';
    case 'int':
      return 'int';
    case 'uint':
      return 'uint';
    case 'float':
      return t.bits === 32 ? 'float32' : 'float64';
    case 'slice':
      return '[]' + typeName(t.elem!);
    case 'map':
      return 'map[string]' + typeName(t.elem!);
    case 'ptr':
      return typeName(t.elem!);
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

/** The struct name an error context names (reflect.Type.Name(): the type's name without its package). */
function structName(t: GoType): string {
  const n = t.name ?? '';
  const dot = n.lastIndexOf('.');
  return dot < 0 ? n : n.slice(dot + 1);
}

/** encoding/json's case-insensitive field match, ASCII-exact and Unicode by upper case (foldName's practical span). */
function fold(s: string): string {
  return s.toUpperCase();
}

/** The JSON kind word of a parsed value, as UnmarshalTypeError.Value spells it. */
function kindWord(v: unknown): string {
  if (typeof v === 'string') return 'string';
  if (typeof v === 'boolean') return 'bool';
  if (Array.isArray(v)) return 'array';
  if (v instanceof OrderedObject) return 'object';
  return 'number';
}

interface Ctx {
  struct: GoType | null;
  fields: string[];
}

function typeError(value: string, t: GoType, ctx: Ctx): Error {
  if (ctx.struct !== null || ctx.fields.length > 0) {
    return new Error(`json: cannot unmarshal ${value} into Go struct field ${ctx.struct ? structName(ctx.struct) : ''}.${ctx.fields.join('.')} of type ${typeName(t)}`);
  }
  return new Error(`json: cannot unmarshal ${value} into Go value of type ${typeName(t)}`);
}


/** The first defect of v against t in document order (null = none): an unknown field or a value of the wrong kind. */
function check(t: GoType, v: unknown, ctx: Ctx): Error | null {
  if (v === null) return null;
  switch (t.kind) {
    case 'ptr':
      return check(t.elem!, v, ctx);
    case 'any':
    case 'raw':
      return null;
    case 'string':
      return typeof v === 'string' ? null : typeError(kindWord(v), t, ctx);
    case 'bool':
      return typeof v === 'boolean' ? null : typeError(kindWord(v), t, ctx);
    case 'int':
    case 'uint':
      // a fraction is Go's "number <literal>"; an exponent or range defect is judged by the decode below
      if (typeof v === 'number' && !Number.isInteger(v)) return typeError('number ' + String(v), t, ctx);
      return typeof v === 'number' || typeof v === 'bigint' ? null : typeError(kindWord(v), t, ctx);
    case 'float':
      return typeof v === 'number' || typeof v === 'bigint' ? null : typeError(kindWord(v), t, ctx);
    case 'slice':
      if (!Array.isArray(v)) return typeError(kindWord(v), t, ctx);
      for (const x of v) {
        const e = check(t.elem!, x, ctx);
        if (e) return e;
      }
      return null;
    case 'map':
      if (!(v instanceof OrderedObject)) return typeError(kindWord(v), t, ctx);
      for (const [, x] of v.entries) {
        const e = check(t.elem!, x, ctx);
        if (e) return e;
      }
      return null;
    case 'struct': {
      if (!(v instanceof OrderedObject)) return typeError(kindWord(v), t, ctx);
      const fields = t.fields!();
      for (const [k, x] of v.entries) {
        const f = fields.find((g) => g.name === k) ?? fields.find((g) => fold(g.name) === fold(k));
        if (!f) return new Error(`json: unknown field ${gotext.goQuote(k)}`);
        const e = check(f.type, x, { struct: t, fields: [...ctx.fields, f.name] });
        if (e) return e;
      }
      return null;
    }
  }
  return null;
}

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
  if (gotext.trimSpace(text) === '') text = '{}';
  let parsed: unknown;
  try {
    parsed = parseOrdered(text);
  } catch (e) {
    throw new PfError(ERROR_CODES.ErrDaemonBadInput, "the call's args: " + (e as Error).message);
  }
  const err = check(t, parsed, { struct: null, fields: [] });
  if (err) throw new PfError(ERROR_CODES.ErrDaemonBadInput, "the call's args: " + err.message);
  let v: T;
  try {
    v = decode(t, text);
  } catch (e) {
    throw new PfError(ERROR_CODES.ErrDaemonBadInput, "the call's args: " + (e as Error).message);
  }
  return (wellFormed(v ?? {}) as T);
}
