// The gostd module against the Go standard library itself: every vector
// conformance/tables/ holds for it — b2-gocompat-vectors.json (written by Go,
// see conformance/go/b2gocompat), c0-flag-vectors.json (quote, durations;
// conformance/go/c0xval) and aihubclient-vectors.json (url, values,
// durations; conformance/go/aihubcall) — replayed through the TS port.
// Strings in the files carry invalid UTF-8 bytes as lone surrogates
// U+DC80–U+DCFF, the form text.ts's decodeGoString gives them.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join as pathJoin } from 'node:path';
import { repoRoot } from '../../contract/scripts/gen-contract.ts';
import * as fp from '../src/gostd/filepath.ts';
import {
  atoi, decodeGoString, encodeGoString, formatDuration, GoValues, goLen, goQuote, goToLower, isGoPrint, isGoSpace, parseBool,
  parseDuration, parseFloat64, parseURL, pathEscape, pathUnescape, queryEscape, queryUnescape, trimSpace,
} from '../src/gostd/index.ts';

import { parseFloat, parseInt, parseUint, underscoreOK } from '../src/gostd/strconv.ts';

type Json = any;
const table = (name: string): Json => JSON.parse(readFileSync(pathJoin(repoRoot, 'conformance', 'tables', name), 'utf8'));
const V: Json = table('b2-gocompat-vectors.json');
const C0: Json = table('c0-flag-vectors.json');
const AH: Json = table('aihubclient-vectors.json');

/** Runs fn over every vector; fn returns null on a match or a description of the difference. */
function check<T>(t: TestContext, name: string, list: T[] | undefined, fn: (v: T) => string | null): void {
  assert.ok(Array.isArray(list) && list.length > 0, `${name}: no vectors in the file`);
  const failures: string[] = [];
  for (const v of list) {
    let msg: string | null;
    try {
      msg = fn(v);
    } catch (e) {
      msg = `${JSON.stringify(v)}: threw ${(e as Error).message}`;
    }
    if (msg !== null) failures.push(msg);
  }
  t.diagnostic(`${name}: ${list.length - failures.length}/${list.length} vectors pass`);
  assert.deepEqual(failures.slice(0, 25), [], `${name}: ${failures.length} of ${list.length} vectors differ from Go`);
}

const q = (s: string): string => goQuote(s);
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);


// ---------------------------------------------------------------- strconv

test('strconv.Atoi', (t) => {
  check(t, 'atoi', V.atoi, (v: Json) => {
    const got = atoi(v.in);
    if (!v.ok) return got === null ? null : `${q(v.in)}: got ${got}, Go errors`;
    if (got === null) return `${q(v.in)}: got error, Go ${v.out}`;
    return Object.is(got, Number(v.out)) ? null : `${q(v.in)}: got ${got}, Go ${v.out}`;
  });
});

function float64Bits(f: number): string {
  const dv = new DataView(new ArrayBuffer(8));
  dv.setFloat64(0, f);
  return dv.getBigUint64(0).toString(16).padStart(16, '0');
}

test('strconv.ParseFloat(s, 64)', (t) => {
  check(t, 'parse_float', V.parse_float, (v: Json) => {
    const got = parseFloat64(v.in);
    if (!v.ok) return got === null ? null : `${q(v.in)}: got ${got}, Go errors`;
    if (got === null) return `${q(v.in)}: got error, Go bits ${v.bits}`;
    if (v.nan) return Number.isNaN(got) ? null : `${q(v.in)}: got ${got}, Go NaN`;
    return float64Bits(got) === v.bits ? null : `${q(v.in)}: got bits ${float64Bits(got)}, Go ${v.bits}`;
  });
});

test('strconv.ParseBool', (t) => {
  check(t, 'parse_bool', V.parse_bool, (v: Json) => {
    const got = parseBool(v.in);
    const want = v.ok ? v.out : null;
    return got === want ? null : `${q(v.in)}: got ${got}, Go ${want}`;
  });
});

// ---------------------------------------------------------------- time

test('time.ParseDuration', (t) => {
  check(t, 'parse_duration', V.parse_duration, (v: Json) => {
    const got = parseDuration(v.in);
    const want = v.ok ? BigInt(v.ns) : null;
    return got === want ? null : `${q(v.in)}: got ${got}, Go ${want}`;
  });
});

test('time.Duration.String', (t) => {
  check(t, 'format_duration', V.format_duration, (v: Json) => {
    const got = formatDuration(BigInt(v.ns));
    return got === v.out ? null : `${v.ns}: got ${q(got)}, Go ${q(v.out)}`;
  });
});


// ---------------------------------------------------------------- net/url

test('net/url.Parse + Hostname/Port/Path', (t) => {
  check(t, 'url', V.url, (v: Json) => {
    const got = parseURL(v.in);
    if (!v.ok) return got === null ? null : `${q(v.in)}: got ${JSON.stringify(got)}, Go errors`;
    const want = { scheme: v.scheme, host: v.host, hostname: v.hostname, port: v.port, path: v.path };
    return same(got, want) ? null : `${q(v.in)}: got ${JSON.stringify(got)}, Go ${JSON.stringify(want)}`;
  });
});

// ---------------------------------------------------------------- path/filepath

test('path/filepath (Unix)', async (t) => {
  const unary = (name: string, fn: (s: string) => unknown) =>
    t.test(name, (tt) => check(tt, `filepath_${name}`, V[`filepath_${name}`], (v: Json) => {
      const got = fn(v.in);
      return same(got, v.out) ? null : `${q(v.in)}: got ${JSON.stringify(got)}, Go ${JSON.stringify(v.out)}`;
    }));
  await unary('clean', fp.clean);
  await unary('is_abs', fp.isAbs);
  await unary('split_list', fp.splitList);
  await unary('ext', fp.ext);
  await unary('base', fp.base);
  await unary('dir', fp.dir);
  await t.test('join', (tt) => check(tt, 'filepath_join', V.filepath_join, (v: Json) => {
    const got = fp.join(...v.elems);
    return got === v.out ? null : `${JSON.stringify(v.elems)}: got ${q(got)}, Go ${q(v.out)}`;
  }));
  await t.test('rel', (tt) => check(tt, 'filepath_rel', V.filepath_rel, (v: Json) => {
    const got = fp.rel(v.base, v.targ);
    const want = v.ok ? v.out : null;
    return got === want ? null : `${q(v.base)}, ${q(v.targ)}: got ${got}, Go ${want}`;
  }));
  await t.test('abs', (tt) => check(tt, 'filepath_abs', V.filepath_abs, (v: Json) => {
    const got = fp.abs(v.in, v.cwd);
    return got === v.out ? null : `${q(v.in)} in ${q(v.cwd)}: got ${q(got)}, Go ${q(v.out)}`;
  }));
  await t.test('abs defaults to process.cwd()', () => {
    assert.equal(fp.abs('x/../y'), fp.join(process.cwd(), 'y'));
    assert.equal(fp.abs('/a/./b/'), '/a/b');
  });
});

// ---------------------------------------------------------------- text.ts

test('text.ts: strconv.Quote', (t) => {
  check(t, 'text_quote', V.text_quote, (v: Json) => (goQuote(v.in) === v.out ? null : `${JSON.stringify(v.in)}: got ${goQuote(v.in)}, Go ${v.out}`));
});

test('text.ts: strings.TrimSpace', (t) => {
  check(t, 'text_trim_space', V.text_trim_space, (v: Json) => {
    const got = trimSpace(v.in);
    return got === v.out ? null : `${q(v.in)}: got ${q(got)}, Go ${q(v.out)}`;
  });
});

test('text.ts: strings.ToLower', (t) => {
  check(t, 'text_to_lower', V.text_to_lower, (v: Json) => {
    const got = goToLower(v.in);
    return got === v.out ? null : `${q(v.in)}: got ${q(got)}, Go ${q(v.out)}`;
  });
});

test('text.ts: UTF-8 bytes <-> string (surrogate escape)', (t) => {
  check(t, 'text_bytes', V.text_bytes, (v: Json) => {
    const bytes = Buffer.from(v.hex, 'hex');
    const dec = decodeGoString(bytes);
    if (dec !== v.str) return `${v.hex}: decoded ${JSON.stringify(dec)}, Go ${JSON.stringify(v.str)}`;
    const enc = encodeGoString(v.str).toString('hex');
    if (enc !== v.hex) return `${JSON.stringify(v.str)}: encoded ${enc}, Go ${v.hex}`;
    return goLen(v.str) === bytes.length ? null : `${v.hex}: goLen ${goLen(v.str)}, Go ${bytes.length}`;
  });
});

/** Expands [lo, hi] ranges to a membership test over 0..0x10FFFF. */
function rangeSet(ranges: [number, number][]): Uint8Array {
  const set = new Uint8Array(0x110000);
  for (const [lo, hi] of ranges) set.fill(1, lo, hi + 1);
  return set;
}

/** Collapses sorted code points to [lo, hi] ranges. */
function toRanges(cps: number[]): [number, number][] {
  const out: [number, number][] = [];
  for (const cp of cps) {
    const last = out[out.length - 1];
    if (last !== undefined && last[1] === cp - 1) last[1] = cp;
    else out.push([cp, cp]);
  }
  return out;
}

const isSurrogate = (cp: number): boolean => cp >= 0xd800 && cp <= 0xdfff;

test('text.ts: unicode.IsSpace over every code point', () => {
  const goSet = rangeSet(V.text_space);
  const diff: number[] = [];
  for (let cp = 0; cp <= 0x10ffff; cp++) if (isGoSpace(cp) !== (goSet[cp] === 1)) diff.push(cp);
  assert.deepEqual(toRanges(diff), []);
});

// text.ts answers from Go's own tables (unicode-go.ts, generated by
// conformance/go/b2gocompat), so both comparisons are exact over every code
// point whatever Unicode version the JS engine carries.
test('text.ts: strconv.IsPrint over every code point', () => {
  const goSet = rangeSet(V.text_print);
  const diff: number[] = [];
  for (let cp = 0; cp <= 0x10ffff; cp++) if (isGoPrint(cp) !== (goSet[cp] === 1)) diff.push(cp);
  assert.deepEqual(toRanges(diff), []);
});

test('text.ts: unicode.ToLower over every code point', () => {
  const goLower = new Map<number, number>(V.text_lower_map);
  const diff: number[] = [];
  for (let cp = 0; cp <= 0x10ffff; cp++) {
    if (isSurrogate(cp)) continue; // a lone surrogate in a TS string is an invalid byte, not a rune
    const want = goLower.get(cp) ?? cp;
    if (goToLower(String.fromCodePoint(cp)) !== String.fromCodePoint(want)) diff.push(cp);
  }
  assert.deepEqual(toRanges(diff), []);
});

// ---------------------------------------------------------------- c0-flag-vectors.json

test('c0: strconv.Quote and time.Duration parse/print', (t) => {
  check(t, 'c0 quote', C0.quote, ([s, want]: [string, string]) => (goQuote(s) === want ? null : `${JSON.stringify(s)}: got ${goQuote(s)}, Go ${want}`));
  check(t, 'c0 durations', C0.durations, ([s, want]: [string, string]) => {
    const ns = parseDuration(s);
    const got = ns === null ? 'error' : formatDuration(ns);
    return got === want ? null : `${JSON.stringify(s)}: got ${got}, Go ${want}`;
  });
});

// ---------------------------------------------------------------- aihubclient-vectors.json

const b64OrNull = (fn: () => Buffer): string | null => {
  try {
    return fn().toString('base64');
  } catch {
    return null;
  }
};

test('aihubclient: net/url escaping and unescaping, Values.Encode', (t) => {
  check(t, 'aihubclient url', AH.url, (v: Json) => {
    const got = {
      path_escape: pathEscape(v.in),
      query_escape: queryEscape(v.in),
      path_unescape: b64OrNull(() => pathUnescape(v.in)),
      query_unescape: b64OrNull(() => queryUnescape(v.in)),
    };
    const want = { path_escape: v.path_escape, query_escape: v.query_escape, path_unescape: v.path_unescape, query_unescape: v.query_unescape };
    return same(got, want) ? null : `${JSON.stringify(v.in)}: got ${JSON.stringify(got)}, Go ${JSON.stringify(want)}`;
  });
  check(t, 'aihubclient values', AH.values, (v: Json) => {
    const q = new GoValues();
    for (const [k, x] of v.pairs ?? []) q.add(k, x);
    return q.encode() === v.encode ? null : `${JSON.stringify(v.pairs)}: got ${q.encode()}, Go ${v.encode}`;
  });
});

test('aihubclient: time.Duration.String', (t) => {
  check(t, 'aihubclient durations', AH.durations, (v: Json) => {
    const got = formatDuration(BigInt(v.ns));
    return got === v.want ? null : `${v.ns}: got ${got}, Go ${v.want}`;
  });
});

const F64 = new DataView(new ArrayBuffer(8));
function bits(f: number): string {
  if (Number.isNaN(f)) return 'NaN';
  F64.setFloat64(0, f);
  return F64.getBigUint64(0).toString(16).padStart(16, '0');
}

// [input, ParseInt(s,0,64), ParseUint(s,0,64), ParseInt(s,10,64), ParseFloat(s,64) bits]
const STRCONV: [string, string, string, string, string][] = [
  ["", "0|syntax", "0|syntax", "0|syntax", "0000000000000000|syntax"],
  ["0", "0|", "0|", "0|", "0000000000000000|"],
  ["-0", "0|", "0|syntax", "0|", "8000000000000000|"],
  ["+5", "5|", "0|syntax", "5|", "4014000000000000|"],
  ["0x", "0|syntax", "0|syntax", "0|syntax", "0000000000000000|syntax"],
  ["0x1F", "31|", "31|", "0|syntax", "0000000000000000|syntax"],
  ["0X1f", "31|", "31|", "0|syntax", "0000000000000000|syntax"],
  ["0o17", "15|", "15|", "0|syntax", "0000000000000000|syntax"],
  ["0b101", "5|", "5|", "0|syntax", "0000000000000000|syntax"],
  ["017", "15|", "15|", "17|", "4031000000000000|"],
  ["08", "0|syntax", "0|syntax", "8|", "4020000000000000|"],
  ["1_000", "1000|", "1000|", "0|syntax", "408f400000000000|"],
  ["0x_1F", "31|", "31|", "0|syntax", "0000000000000000|syntax"],
  ["0_7", "7|", "7|", "0|syntax", "401c000000000000|"],
  ["1__0", "0|syntax", "0|syntax", "0|syntax", "0000000000000000|syntax"],
  ["9223372036854775807", "9223372036854775807|", "9223372036854775807|", "9223372036854775807|", "43e0000000000000|"],
  ["9223372036854775808", "9223372036854775807|range", "9223372036854775808|", "9223372036854775807|range", "43e0000000000000|"],
  ["-9223372036854775809", "-9223372036854775808|range", "0|syntax", "-9223372036854775808|range", "c3e0000000000000|"],
  ["18446744073709551615", "9223372036854775807|range", "18446744073709551615|", "9223372036854775807|range", "43f0000000000000|"],
  ["18446744073709551616", "9223372036854775807|range", "18446744073709551615|range", "9223372036854775807|range", "43f0000000000000|"],
  ["99999999999999999999x", "9223372036854775807|range", "18446744073709551615|range", "9223372036854775807|range", "0000000000000000|syntax"],
  ["inf", "0|syntax", "0|syntax", "0|syntax", "7ff0000000000000|"],
  ["+Infinity", "0|syntax", "0|syntax", "0|syntax", "7ff0000000000000|"],
  ["-infin", "0|syntax", "0|syntax", "0|syntax", "0000000000000000|syntax"],
  ["nan", "0|syntax", "0|syntax", "0|syntax", "NaN|"],
  ["+nan", "0|syntax", "0|syntax", "0|syntax", "0000000000000000|syntax"],
  ["1e3", "0|syntax", "0|syntax", "0|syntax", "408f400000000000|"],
  [".5e-3", "0|syntax", "0|syntax", "0|syntax", "3f40624dd2f1a9fc|"],
  ["1_0.5", "0|syntax", "0|syntax", "0|syntax", "4025000000000000|"],
  ["1e_3", "0|syntax", "0|syntax", "0|syntax", "0000000000000000|syntax"],
  ["0x1p-2", "0|syntax", "0|syntax", "0|syntax", "3fd0000000000000|"],
  ["0x1.8p1", "0|syntax", "0|syntax", "0|syntax", "4008000000000000|"],
  ["0x1", "1|", "1|", "0|syntax", "0000000000000000|syntax"],
  ["0x1p-1075", "0|syntax", "0|syntax", "0|syntax", "0000000000000000|"],
  ["0x1p1024", "0|syntax", "0|syntax", "0|syntax", "7ff0000000000000|range"],
  ["1e400", "0|syntax", "0|syntax", "0|syntax", "7ff0000000000000|range"],
  ["4.9e-324", "0|syntax", "0|syntax", "0|syntax", "0000000000000001|"],
  ["1.7976931348623159e308", "0|syntax", "0|syntax", "0|syntax", "7ff0000000000000|range"],
  ["1.2.3", "0|syntax", "0|syntax", "0|syntax", "0000000000000000|syntax"],
  [" 1", "0|syntax", "0|syntax", "0|syntax", "0000000000000000|syntax"],
  ["é", "0|syntax", "0|syntax", "0|syntax", "0000000000000000|syntax"],
];

test('strconv: ParseInt / ParseUint (base 0 and 10), ParseFloat', () => {
  for (const [s, i0, u0, i10, f] of STRCONV) {
    const a = parseInt(s, 0, 64);
    assert.equal(`${a.v}|${a.err ?? ''}`, i0, `ParseInt(${JSON.stringify(s)}, 0)`);
    const b = parseUint(s, 0, 64);
    assert.equal(`${b.v}|${b.err ?? ''}`, u0, `ParseUint(${JSON.stringify(s)}, 0)`);
    const c = parseInt(s, 10, 64);
    assert.equal(`${c.v}|${c.err ?? ''}`, i10, `ParseInt(${JSON.stringify(s)}, 10)`);
    const d = parseFloat(s);
    assert.equal(`${bits(d.v)}|${d.err ?? ''}`, f, `ParseFloat(${JSON.stringify(s)})`);
  }
  assert.equal(underscoreOK('1_000'), true);
  assert.equal(underscoreOK('0x_1F'), true);
  assert.equal(underscoreOK('_1'), false);
  assert.equal(underscoreOK('1__0'), false);
  assert.equal(underscoreOK('1_'), false);
});
