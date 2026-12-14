import { ERROR_CODES, OrderedObject, parseOrdered } from '@polyforge/contract/host';
import { diagnosticString, GoRawJSON, PfError } from '@polyforge/kernel';

// Config and command input treat NEL as whitespace, but not the BOM.
export const trimSpace = (s: string) => s.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '');

function kind(v: unknown): string {
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'boolean') return 'bool';
  return typeof v === 'bigint' ? 'number' : typeof v;
}

// JSON syntax is validated by the caller. Raw values preserve their numeric spelling and duplicate keys.
export function* rawMembers(text: string): Generator<[string, string]> {
  let depth = 0, start = 0, key: string | undefined;
  for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\],:]/g)) {
    const s = token[0];
    if (depth === 1) {
      if (s.startsWith('"') && key === undefined) key = JSON.parse(s);
      else if (s === ':') start = token.index + 1;
      else if ((s === ',' || s === '}') && key !== undefined) {
        yield [key, text.slice(start, token.index).trim()];
        key = undefined;
      }
    }
    if (s === '{' || s === '[') depth++;
    if (s === '}' || s === ']') depth--;
  }
}

/** The last member's text of the key (case folded), keeping its bytes; "" when there is none. */
function rawMember(text: string, key: string): string {
  let out = '';
  for (const [name, member] of rawMembers(text)) {
    if (name.toLowerCase() === key.toLowerCase()) out = member;
  }
  return out;
}

/** The text of each object element of a JSON array's text, in order; any other element is of no shape here. */
function* rawElements(text: string): Generator<string> {
  let depth = 0, start = 0;
  for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]]/g)) {
    const s = token[0];
    if (s.length !== 1) continue; // a string token is no bracket
    if (depth === 1 && s === '{') start = token.index;
    if (s === '{' || s === '[') depth++;
    else {
      depth--;
      if (depth === 1 && s === '}') yield text.slice(start, token.index + 1);
      if (depth === 0) return;
    }
  }
}

// Keep document order, including duplicate keys: the first refusal wins.
function members(text: string, prefix: string, name = ''): [string, unknown][] {
  if (!trimSpace(text)) return [];
  let obj: unknown;
  try { obj = parseOrdered(text); }
  catch (e) { throw new PfError(ERROR_CODES.ErrDaemonBadInput, prefix + (e as Error).message); }
  if (obj === null) return [];
  if (!(obj instanceof OrderedObject)) {
    throw new PfError(ERROR_CODES.ErrDaemonBadInput, `${prefix}json: cannot unmarshal ${kind(obj)} into Go value of type ${name}`);
  }
  return obj.entries;
}

export function requestText<K extends string>(body: Uint8Array, keys: readonly K[]): Partial<Record<K, string>> {
  const out: Partial<Record<K, string>> = {};
  for (const [field, value] of members(Buffer.from(body.subarray(0, 8 << 20)).toString(), 'body: ')) {
    const k = keys.find(key => key === field.toLowerCase());
    if (!k || value === null) continue;
    if (typeof value !== 'string') {
      throw new PfError(ERROR_CODES.ErrDaemonBadInput, `body: json: cannot unmarshal ${kind(value)} into Go struct field .${k} of type string`);
    }
    out[k] = value;
  }
  return out;
}

/** One call-arg field's required shape: a flat JSON value, or a list of objects each carrying these fields. */
export type ArgShape = 'string' | 'int' | 'bool' | 'strings' | 'any' | 'raw' | { list: Record<string, ArgShape> };
export type ArgSpec = Record<string, ArgShape>;

/** Every decoded string with its invalid UTF-8 (a lone surrogate of the lossless Go string) as U+FFFD; raw bytes kept. */
function wellFormed(v: unknown): unknown {
  if (typeof v === 'string') return v.toWellFormed();
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(wellFormed);
  const out: Record<string, unknown> = {};
  for (const [k, x] of v instanceof OrderedObject ? v.entries : Object.entries(v)) out[k] = wellFormed(x);
  return out;
}

/** One arg's value checked for its shape (null leaves a flat field as it was); a raw field keeps its member's bytes. */
function argValue(key: string, shape: ArgShape, value: unknown, text: string, prefix: string): unknown {
  const refuse = (word: string): never => {
    throw new PfError(ERROR_CODES.ErrDaemonBadInput, prefix + `"${key}" must be ${word}`);
  };
  switch (shape) {
    case 'string': {
      if (typeof value !== 'string') refuse('a string');
      return (value as string).toWellFormed();
    }
    case 'int': {
      if (!((typeof value === 'number' && Number.isInteger(value)) || typeof value === 'bigint')) refuse('an integer');
      return value;
    }
    case 'bool': {
      if (typeof value !== 'boolean') refuse('a boolean');
      return value;
    }
    case 'strings': {
      if (value === null) return null;
      if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) refuse('a list of strings');
      return (value as string[]).map((v) => v.toWellFormed());
    }
    case 'any':
      return wellFormed(value);
    case 'raw':
      return value === null ? null : new GoRawJSON(rawMember(text, key));
  }
}

/** One object's fields decoded against the spec: a key it does not carry refused, each value checked for its shape. */
function argFields(value: unknown, spec: ArgSpec, text: string, prefix: string): Record<string, unknown> {
  if (value === null) return {};
  if (!(value instanceof OrderedObject)) throw new PfError(ERROR_CODES.ErrDaemonBadInput, prefix + 'the args are a JSON object');
  const out: Record<string, unknown> = {};
  for (const [name, v] of value.entries) {
    const key = Object.keys(spec).find((k) => k.toLowerCase() === name.toLowerCase());
    if (key === undefined) {
      throw new PfError(ERROR_CODES.ErrDaemonBadInput, prefix + `json: unknown field ${diagnosticString(name)}`);
    }
    const shape = spec[key]!;
    if (typeof shape === 'object') {
      if (v === null) { out[key] = null; continue; }
      if (!Array.isArray(v)) throw new PfError(ERROR_CODES.ErrDaemonBadInput, prefix + `"${key}" must be a list`);
      const elements = [...rawElements(rawMember(text, key))];
      let at = 0;
      out[key] = v.map((e) => argFields(e, shape.list, e instanceof OrderedObject ? elements[at++] ?? '' : '', prefix));
      continue;
    }
    if (v === null && (shape === 'string' || shape === 'int' || shape === 'bool')) continue;
    out[key] = argValue(key, shape, v, text, prefix);
  }
  return out;
}

/**
 * The call's args ("" = none, null no fields) decoded strictly into spec's keys: a key the spec does not carry is
 * refused, and so is a value of the wrong shape; a key's spelling folds case; a raw field keeps its member's bytes.
 * The first defect in document order is the refusal the caller answers.
 */
export function stepArgs(raw: GoRawJSON | undefined, spec: ArgSpec): Record<string, unknown> {
  const prefix = "the call's args: ";
  const text = raw?.text ?? '';
  if (trimSpace(text) === '') return {};
  let value: unknown;
  try {
    value = parseOrdered(text);
  } catch (e) {
    throw new PfError(ERROR_CODES.ErrDaemonBadInput, prefix + (e as Error).message);
  }
  return argFields(value, spec, text, prefix);
}
