// resolve.ts — implicit scalar resolution and the tag short/long forms
// (polyforge#286 dev.29 B1). A line-by-line port of gopkg.in/yaml.v3
// v3.0.1 resolve.go (encodeBase64 left out: the encoder is not ported);
// Copyright (c) 2011-2019 Canonical Ltd, Apache-2.0.
//
// resolve returns Go's (tag, value) pair with the value in the TS shape of
// values.ts: int → bigint, uint64 → GoUint, float64 → number, time.Time →
// GoTime, nil → null, a string as is.

import { failf, goPanic } from './errors.ts';
import { parseTimestamp } from './gotime.ts';
import { parseFloat, parseInt, parseUint } from '../../../pf-core/src/gostd/strconv.ts';
import { GoUint, type GoValue } from './values.ts';

export { parseTimestamp } from './gotime.ts';

export const nullTag = '!!null';
export const boolTag = '!!bool';
export const strTag = '!!str';
export const intTag = '!!int';
export const floatTag = '!!float';
export const timestampTag = '!!timestamp';
export const seqTag = '!!seq';
export const mapTag = '!!map';
export const binaryTag = '!!binary';
export const mergeTag = '!!merge';

export const longTagPrefix = 'tag:yaml.org,2002:';

// resolveTable: the hint for a scalar's first byte.
const resolveTable = new Uint8Array(256);
// resolveMap: the scalars resolved by lookup.
const resolveMap = new Map<string, [GoValue, string]>();

{
  const t = resolveTable;
  t[0x2b] = 0x53; // '+' → 'S' (Sign)
  t[0x2d] = 0x53; // '-' → 'S'
  for (const c of '0123456789') t[c.charCodeAt(0)] = 0x44; // 'D' (Digit)
  for (const c of 'yYnNtTfFoO~') t[c.charCodeAt(0)] = 0x4d; // 'M' (In map)
  t[0x2e] = 0x2e; // '.' (Float, potentially in map)

  const resolveMapList: [GoValue, string, string[]][] = [
    [true, boolTag, ['true', 'True', 'TRUE']],
    [false, boolTag, ['false', 'False', 'FALSE']],
    [null, nullTag, ['', '~', 'null', 'Null', 'NULL']],
    [NaN, floatTag, ['.nan', '.NaN', '.NAN']],
    [Infinity, floatTag, ['.inf', '.Inf', '.INF']],
    [Infinity, floatTag, ['+.inf', '+.Inf', '+.INF']],
    [-Infinity, floatTag, ['-.inf', '-.Inf', '-.INF']],
    ['<<', mergeTag, ['<<']],
  ];
  for (const [v, tag, l] of resolveMapList) {
    for (const s of l) resolveMap.set(s, [v, tag]);
  }
}

const longTags = new Map<string, string>();
const shortTags = new Map<string, string>();
for (const stag of [nullTag, boolTag, strTag, intTag, floatTag, timestampTag, seqTag, mapTag, binaryTag, mergeTag]) {
  const ltag = longTag(stag);
  longTags.set(stag, ltag);
  shortTags.set(ltag, stag);
}

/** shortTag: "tag:yaml.org,2002:x" → "!!x". */
export function shortTag(tag: string): string {
  if (tag.startsWith(longTagPrefix)) {
    const stag = shortTags.get(tag);
    if (stag !== undefined) return stag;
    return '!!' + tag.slice(longTagPrefix.length);
  }
  return tag;
}

/** longTag: "!!x" → "tag:yaml.org,2002:x". */
export function longTag(tag: string): string {
  if (tag.startsWith('!!')) {
    const ltag = longTags.get(tag);
    if (ltag !== undefined) return ltag;
    return longTagPrefix + tag.slice(2);
  }
  return tag;
}

/** resolvableTag. */
export function resolvableTag(tag: string): boolean {
  switch (tag) {
    case '':
    case strTag:
    case boolTag:
    case intTag:
    case floatTag:
    case nullTag:
    case timestampTag:
      return true;
  }
  return false;
}

const yamlStyleFloat = /^[-+]?(\.[0-9]+|[0-9]+(\.[0-9]*)?)([eE][-+]?[0-9]+)?$/;

/** The first UTF-8 byte of a non-empty JS string. */
function firstByte(s: string): number {
  const c = s.codePointAt(0)!;
  if (c < 0x80) return c;
  if (c < 0x800) return 0xc0 | (c >> 6);
  if (c < 0x10000) return 0xe0 | (c >> 12);
  return 0xf0 | (c >> 18);
}

/** An int from ParseInt (on 64-bit Go `intv == int64(int(intv))` always holds). */
function intResult(v: bigint): [string, GoValue] {
  return [intTag, v];
}

/** resolve(tag, in) without the deferred check. */
function resolveInner(tag: string, inp: string): [string, GoValue] {
  // Any data is accepted as a !!str or !!binary.
  // Otherwise, the prefix is enough of a hint about what it might be.
  let hint = 0x4e; // 'N'
  if (inp !== '') hint = resolveTable[firstByte(inp)]!;
  if (hint !== 0 && tag !== strTag && tag !== binaryTag) {
    // Handle things we can lookup in a map.
    const item = resolveMap.get(inp);
    if (item !== undefined) return [item[1], item[0]];

    // Base 60 floats are a bad idea, were dropped in YAML 1.2, and
    // are purposefully unsupported here. They're still quoted on
    // the way out for compatibility with other parser, though.

    switch (hint) {
      case 0x4d: // 'M'
        // We've already checked the map above.
        break;
      case 0x2e: {
        // '.': Not in the map, so maybe a normal float.
        const f = parseFloat(inp);
        if (f.err === null) return [floatTag, f.v];
        break;
      }
      case 0x44: // 'D'
      case 0x53: {
        // 'S': Int, float, or timestamp.
        // Only try values as a timestamp if the value is unquoted or there's an explicit
        // !!timestamp tag.
        if (tag === '' || tag === timestampTag) {
          const t = parseTimestamp(inp);
          if (t !== null) return [timestampTag, t];
        }

        const plain = inp.replaceAll('_', '');
        const i = parseInt(plain, 0, 64);
        if (i.err === null) return intResult(i.v);
        const u = parseUint(plain, 0, 64);
        if (u.err === null) return [intTag, new GoUint(u.v)];
        if (yamlStyleFloat.test(plain)) {
          const f = parseFloat(plain);
          if (f.err === null) return [floatTag, f.v];
        }
        if (plain.startsWith('0b')) {
          const i2 = parseInt(plain.slice(2), 2, 64);
          if (i2.err === null) return intResult(i2.v);
          const u2 = parseUint(plain.slice(2), 2, 64);
          if (u2.err === null) return [intTag, new GoUint(u2.v)];
        } else if (plain.startsWith('-0b')) {
          const i2 = parseInt('-' + plain.slice(3), 2, 64);
          if (i2.err === null) return intResult(i2.v);
        }
        // Octals as introduced in version 1.2 of the spec.
        // Octals from the 1.1 spec, spelled as 0777, are still
        // decoded by default in v3 as well for compatibility.
        // May be dropped in v4 depending on how usage evolves.
        if (plain.startsWith('0o')) {
          const i2 = parseInt(plain.slice(2), 8, 64);
          if (i2.err === null) return intResult(i2.v);
          const u2 = parseUint(plain.slice(2), 8, 64);
          if (u2.err === null) return [intTag, new GoUint(u2.v)];
        } else if (plain.startsWith('-0o')) {
          const i2 = parseInt('-' + plain.slice(3), 8, 64);
          if (i2.err === null) return intResult(i2.v);
        }
        break;
      }
      default:
        goPanic('internal error: missing handler for resolver table: ' + String.fromCharCode(hint) + ' (with ' + inp + ')');
    }
  }
  return [strTag, inp];
}

/** resolve: the tag and value a scalar resolves to under an (optional) explicit tag. */
export function resolve(tag: string, inp: string): [string, GoValue] {
  tag = shortTag(tag);
  if (!resolvableTag(tag)) return [tag, inp];
  let [rtag, out] = resolveInner(tag, inp);
  // the deferred check
  if (tag === '' || tag === rtag || tag === strTag || tag === binaryTag) return [rtag, out];
  if (tag === floatTag && rtag === intTag && typeof out === 'bigint') {
    rtag = floatTag;
    out = Number(out);
    return [rtag, out];
  }
  failf(`cannot decode ${shortTag(rtag)} \`${inp}\` as a ${shortTag(tag)}`);
}
