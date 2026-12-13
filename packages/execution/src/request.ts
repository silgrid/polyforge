import { ERROR_CODES, OrderedObject, parseOrdered } from '@polyforge/contract/host';
import { PfError, type GoRawJSON } from '@polyforge/kernel';

// Config and command input treat NEL as whitespace, but not the BOM.
export const trimSpace = (s: string) => s.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '');

export function quoted(text: string): string {
  return JSON.stringify(text).replace(/\\\\|\\u00([01][\da-f])|\\udc([89a-f][\da-f])|[^ \p{L}\p{M}\p{N}\p{P}\p{S}]/gu, (s, hex, byte) => {
    if (s === '\\\\') return s;
    if (hex === '07') return '\\a';
    if (hex === '0b') return '\\v';
    if (hex || byte) return '\\x' + (hex ?? byte);
    const cp = s.codePointAt(0)!;
    if (cp === 127) return '\\x7f';
    return cp <= 0xffff ? '\\u' + cp.toString(16).padStart(4, '0') : '\\U' + cp.toString(16).padStart(8, '0');
  });
}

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

type Input<K extends string, L extends string> = Partial<Record<K, string>> & Partial<Record<L, string[] | null>> & { mine?: boolean; limit?: number | bigint };

export function stepInput<K extends string, L extends string = never>(
  raw: GoRawJSON | undefined, strings: readonly K[],
  options: { list?: L; limit?: 'limit'; mine?: boolean; name?: string } = {},
): Input<K, L> {
  const prefix = "the call's args: ";
  const out: Record<string, unknown> = {};
  const keys = [...strings, options.list, options.limit, options.mine ? 'mine' : undefined];
  for (const [field, value] of members(raw?.text ?? '', prefix, options.name)) {
    const k = keys.find(key => key?.toLowerCase() === field.toLowerCase());
    if (!k) throw new PfError(ERROR_CODES.ErrDaemonBadInput, `${prefix}json: unknown field ${quoted(field)}`);
    const bad = (v: unknown, type: string): never => {
      const word = type === 'int' && typeof v === 'number' ? `number ${v}` : kind(v);
      const name = options.name?.split('.').at(-1) ?? '';
      throw new PfError(ERROR_CODES.ErrDaemonBadInput, `${prefix}json: cannot unmarshal ${word} into Go struct field ${name}.${k} of type ${type}`);
    };
    if (k === options.list) {
      if (value === null) out[k] = null;
      else if (!Array.isArray(value)) bad(value, '[]string');
      else {
        const prev = out[k];
        out[k] = value.map((v, i) => v === null ? (Array.isArray(prev) ? prev[i] : undefined)
          : typeof v === 'string' ? v.toWellFormed() : bad(v, 'string'));
      }
    } else if (value !== null) {
      if (k === 'mine') out[k] = typeof value === 'boolean' ? value : bad(value, 'bool');
      else if (k === 'limit') {
        out[k] = typeof value === 'bigint' || Number.isInteger(value) ? value : bad(value, 'int');
      } else out[k] = typeof value === 'string' ? value.toWellFormed() : bad(value, 'string');
    }
  }
  if (out.limit !== undefined) {
    for (const [field, literal] of rawMembers(raw!.text)) {
      if (field.toLowerCase() !== 'limit' || literal === 'null') continue;
      if (!/^-?\d+$/.test(literal) || BigInt.asIntN(64, BigInt(literal)) !== BigInt(literal)) {
        throw new PfError(ERROR_CODES.ErrDaemonBadInput, `${prefix}json: cannot unmarshal number ${literal} into Go value of kind int`);
      }
    }
  }
  return out as Input<K, L>;
}
