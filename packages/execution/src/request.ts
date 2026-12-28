import { ERROR_CODES, answerStrings, trimSpace } from '@polyforge/contract/host';
import { diagnosticString, errorText, GoRawJSON, PfError } from '@polyforge/kernel';

const refusal = (detail: string) => new PfError(ERROR_CODES.ErrDaemonBadInput, detail);

/** The string fields among `keys`; the body's other fields are ignored. */
export function requestText<K extends string>(body: Uint8Array, keys: readonly K[]): Partial<Record<K, string>> {
  const text = Buffer.from(body.subarray(0, 8 << 20)).toString();
  if (trimSpace(text) === '') return {};
  try {
    return answerStrings(JSON.parse(text), keys, '');
  } catch (e) {
    throw refusal('body: ' + errorText(e));
  }
}

/** A flat JSON value, or a list of objects each carrying these fields. */
export type ArgShape = 'string' | 'int' | 'bool' | 'strings' | 'any' | 'raw' | { list: Record<string, ArgShape> };
export type ArgSpec = Record<string, ArgShape>;

const words = { string: 'a string', int: 'an integer', bool: 'a boolean', strings: 'a list of strings', any: '', raw: '' };

function fits(shape: ArgShape, v: unknown): boolean {
  switch (shape) {
    case 'string': return typeof v === 'string';
    case 'int': return Number.isInteger(v);
    case 'bool': return typeof v === 'boolean';
    case 'strings': return Array.isArray(v) && v.every(x => typeof x === 'string');
    default: return true;
  }
}

function argFields(value: unknown, spec: ArgSpec, prefix: string): Record<string, unknown> {
  if (value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw refusal(prefix + 'the args are a JSON object');
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    const shape = Object.hasOwn(spec, key) ? spec[key]! : undefined;
    if (shape === undefined) throw refusal(`${prefix}unknown field ${diagnosticString(key)}`);
    if (shape === 'raw') {
      out[key] = new GoRawJSON(JSON.stringify(v));
    } else if (v === null) {
      if (shape !== 'string' && shape !== 'int' && shape !== 'bool') out[key] = null;
    } else if (typeof shape === 'object') {
      if (!Array.isArray(v)) throw refusal(`${prefix}"${key}" must be a list`);
      out[key] = v.map(e => argFields(e, shape.list, prefix));
    } else {
      if (!fits(shape, v)) throw refusal(`${prefix}"${key}" must be ${words[shape]}`);
      out[key] = v;
    }
  }
  return out;
}

/**
 * The call's args ("" = none) as spec's fields. A key the spec does not carry is refused, and so is a value of the wrong
 * shape: the first defect in document order. A null flat field reads as absent; a string is well formed, as AIHub stores
 * it.
 */
export function stepArgs(raw: GoRawJSON | undefined, spec: ArgSpec): Record<string, unknown> {
  const prefix = "the call's args: ";
  const text = raw?.text ?? '';
  if (trimSpace(text) === '') return {};
  let value: unknown;
  try {
    value = JSON.parse(text, (_, v) => (typeof v === 'string' ? v.toWellFormed() : v));
  } catch (e) {
    throw refusal(prefix + errorText(e));
  }
  return argFields(value, spec, prefix);
}
