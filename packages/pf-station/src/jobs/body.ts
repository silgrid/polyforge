// body.ts — the station routes' request-body decoding (polyforge#286 dev.29 E2; dev.30 M6: the one copy the job,
// analysis, Cell and /ops/config routes share). Go: routes.go decodeBody (:219, an 8 MiB json.Unmarshal; an empty
// body is no error) and the json.NewDecoder + DisallowUnknownFields decode of the answer and overrides routes. A
// refusal is a PfError DAEMON-400 with Go's prefix ("body: ", "decode: "); a route handler lets it propagate (the
// Router answers it).
//
// A value of the wrong JSON kind is refused with Go's UnmarshalTypeError text (`json: cannot unmarshal <kind> into
// Go struct field <Struct>.<path> of type <T>`), an unknown key (strict decode only) with `json: unknown field
// "<key>"`; the first defect in document order wins, as Go's decoder keeps the first. A syntax error's text is the
// pf-core parser's, not Go's scanner's (registered as an allowed difference: no CLI sends one).

import { ERROR_CODES, OrderedObject, decode, parseOrdered, type GoType } from '@polyforge/pf-core/contract';
import { gotext } from '@polyforge/pf-core/config';
import { PfError } from '@polyforge/pf-core/errors';

/** Go decodeBody's io.LimitReader bound. */
export const maxBodyBytes = 8 << 20;

/** Go decodeBody: the body (at most 8 MiB read) into t; empty (only whitespace) decodes to {}; refusal "body: …". */
export function decodeBody<T>(t: GoType<T>, body: Uint8Array): T {
  const text = Buffer.from(body.subarray(0, maxBodyBytes)).toString('utf8');
  if (gotext.trimSpace(text) === '') return {} as T;
  return decodeChecked(t, text, false, 'body: ');
}

/**
 * Go json.NewDecoder(r.Body) + DisallowUnknownFields + Decode: the body's JSON value strictly into t — an unknown
 * key at any depth or a value of the wrong kind refuses; an empty body is Go's "EOF"; refusal "decode: …".
 */
export function decodeStrict<T>(t: GoType<T>, body: Uint8Array): T {
  const text = Buffer.from(body).toString('utf8');
  if (gotext.trimSpace(text) === '') throw new PfError(ERROR_CODES.ErrDaemonBadInput, 'decode: EOF');
  return decodeChecked(t, text, true, 'decode: ');
}

/**
 * The one checked decode under decodeBody, decodeStrict and the step call's decodeArgs (E1, CDEDUP): text into t,
 * strict = DisallowUnknownFields; a syntax error, unknown key or wrong-kind value is a PfError DAEMON-400 prefix + text.
 */
export function decodeChecked<T>(t: GoType<T>, text: string, strict: boolean, prefix: string): T {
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
      return t.bits === 32 ? 'float32' : 'float64';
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
          if (strict) return `json: unknown field ${gotext.goQuote(k)}`;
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
