// The Go-style encoder against encoding/json itself: the vectors of
// conformance/tables/gojson-vectors.json (written by Go, see
// conformance/go/gojsonvec) for what the encoder keeps, replayed byte for
// byte, plus the TS-only cases (Maps, OrderedObject, GoTyped, Date, lone
// surrogates, errors) and the three things a bare JSON.stringify gets wrong
// (int64 extremes, a Buffer, NaN). The vectors of what dev.30 COMPAT dropped
// (float32, omitzero, `,string`, fixed arrays) are not replayed: no
// descriptor uses them.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { GoRawJSON, httpStatusOf } from '../../kernel/src/index.ts';
import { ERROR_CODE_TABLE, GoJSONError, GoTyped, OrderedObject, api, compact, decode, encodeLine, envelopeLine, formatTime, go, indent, marshal, marshalIndent, parseOrdered, quote, type GoType } from '../../contract/index.ts';
import { repoRoot } from '../../contract/scripts/gen-contract.ts';

const vectors = JSON.parse(readFileSync(join(repoRoot, 'conformance', 'tables', 'gojson-vectors.json'), 'utf8'));

// conformance/go/gojsonvec's vecAll, field for field, without the fields of dropped options (f32, slz, tz, str, inz)
const DROPPED = new Set(['f32', 'slz', 'tz', 'str', 'inz']);
const vecInner = go.struct('gojsonvec.vecInner', () => [go.field('a', go.string), go.field('b', go.int, 'omitempty')]);
const vecAll = go.struct<Record<string, unknown>>('gojsonvec.vecAll', () => [
  go.field('s', go.string),
  go.field('so', go.string, 'omitempty'),
  go.field('i', go.int),
  go.field('io', go.int, 'omitempty'),
  go.field('i64', go.int),
  go.field('u64', go.uint),
  go.field('f', go.float64),
  go.field('fo', go.float64, 'omitempty'),
  go.field('b', go.bool),
  go.field('bo', go.bool, 'omitempty'),
  go.field('p', go.ptr(go.string)),
  go.field('po', go.ptr(go.string), 'omitempty'),
  go.field('pi', go.ptr(go.int), 'omitempty'),
  go.field('sl', go.slice(go.string)),
  go.field('slo', go.slice(go.string), 'omitempty'),
  go.field('m', go.map(go.int)),
  go.field('mo', go.map(go.int), 'omitempty'),
  go.field('ma', go.map(go.any), 'omitempty'),
  go.field('any', go.any),
  go.field('anyo', go.any, 'omitempty'),
  go.field('raw', go.raw),
  go.field('rawo', go.raw, 'omitempty'),
  go.field('t', go.time),
  go.field('to', go.time, 'omitempty'),
  go.field('d', go.duration),
  go.field('by', go.bytes),
  go.field('in', vecInner),
  go.field('inp', go.ptr(vecInner), 'omitempty'),
  go.field('ins', go.slice(vecInner)),
  go.field('e1', go.string),
  go.field('e2', go.int, 'omitempty'),
  go.field('Untagged', go.string),
  go.field('-', go.string),
]);

/** Go's text of a vecAll with the dropped fields' members taken out (re-encoded untyped: key order and bytes kept). */
function withoutDropped(goText: string, opts: { escapeHTML?: boolean } = {}): OrderedObject {
  const o = parseOrdered(goText) as OrderedObject;
  assert.equal(marshal(go.any, o, opts), compact(goText, opts.escapeHTML ?? true), 'the untyped re-encode keeps Go’s bytes');
  return new OrderedObject(o.entries.filter(([k]) => !DROPPED.has(k)));
}

test('Go vectors: strings (escaping, HTML, U+2028/9, invalid UTF-8)', { timeout: 10_000 }, () => {
  assert.ok(vectors.strings.length >= 10);
  for (const v of vectors.strings) {
    const bytes = new Uint8Array(Buffer.from(v.bytes_b64, 'base64'));
    assert.equal(quote(bytes, true), v.html, `${v.name} (bytes, HTML)`);
    assert.equal(quote(bytes, false), v.nohtml, `${v.name} (bytes, no HTML)`);
    if (v.valid_utf8) {
      const s = Buffer.from(bytes).toString('utf8');
      assert.equal(marshal(go.string, s), v.html, `${v.name} (string, HTML)`);
      assert.equal(marshal(go.string, s, { escapeHTML: false }), v.nohtml, `${v.name} (string, no HTML)`);
    }
  }
});

test('Go vectors: float64, int64, uint64', { timeout: 10_000 }, () => {
  const kinds = new Set<string>();
  for (const v of vectors.numbers) {
    if (v.type === 'float32') continue;
    kinds.add(v.type);
    const got = v.type === 'float64' ? marshal(go.float64, Number(v.in)) : marshal(v.type === 'int64' ? go.int : go.uint, BigInt(v.in));
    assert.equal(got, v.out, `${v.type} ${v.in}`);
  }
  assert.deepEqual([...kinds].sort(), ['float64', 'int64', 'uint64']);
});

test('Go vectors: time.Time as RFC 3339 with nanoseconds', { timeout: 10_000 }, () => {
  for (const v of vectors.times) assert.equal(marshal(go.time, v.in), v.out, v.in);
});

test('Go vectors: map keys sorted as Go sorts them', { timeout: 10_000 }, () => {
  for (const v of vectors.maps) {
    const m = decode(go.map(go.int), v.in);
    assert.equal(marshal(go.map(go.int), m), v.html, v.in);
    assert.equal(marshal(go.map(go.int), m, { escapeHTML: false }), v.nohtml, v.in);
    // a Map encodes like the object
    assert.equal(marshal(go.map(go.int), new Map(Object.entries(m!))), v.html);
  }
});

test('Go vectors: json.RawMessage compaction', { timeout: 10_000 }, () => {
  for (const v of vectors.compact) {
    assert.equal(marshal(go.raw, new GoRawJSON(v.in)), v.html, v.in);
    assert.equal(marshal(go.raw, new GoRawJSON(v.in), { escapeHTML: false }), v.nohtml, v.in);
    assert.equal(compact(v.in, true), v.html);
  }
});

test('Go vectors: structs (order, omitempty per kind, embedded) via Marshal, MarshalIndent and Encoder', { timeout: 10_000 }, () => {
  assert.ok(vectors.structs.length >= 4);
  for (const v of vectors.structs) {
    const x = decode(vecAll, v.in);
    assert.equal(marshal(vecAll, x), marshal(go.any, withoutDropped(v.marshal)), `${v.name}: Marshal`);
    assert.equal(marshalIndent(vecAll, x, '', '  '), marshalIndent(go.any, withoutDropped(v.indent), '', '  '), `${v.name}: MarshalIndent`);
    assert.equal(marshalIndent(vecAll, x, '>', '\t'), marshalIndent(go.any, withoutDropped(v.indent_prefix.replaceAll('\n>', '\n')), '>', '\t'), `${v.name}: MarshalIndent with prefix`);
    const noHTML = { escapeHTML: false };
    assert.equal(encodeLine(vecAll, x, { ...noHTML, indent: '  ' }), encodeLine(go.any, withoutDropped(v.encoder_nohtml, noHTML), { ...noHTML, indent: '  ' }), `${v.name}: Encoder`);
  }
});

test('an untyped plain object or Map is a Go map (sorted keys); an OrderedObject keeps its order; a GoTyped uses its type', { timeout: 10_000 }, () => {
  assert.equal(marshal(go.any, { b: 1, a: [true, null], c: undefined }), '{"a":[true,null],"b":1}');
  // code point order: U+FFFF before U+1F600 (UTF-16 order would swap them); "10" before "9" (a JS object would not)
  assert.equal(marshal(go.any, new Map([['😀', 1], ['\uffff', 2], ['a', 3]])), '{"a":3,"\uffff":2,"😀":1}');
  assert.equal(marshal(go.map(go.int), { 9: 2, 10: 1, Z: 5 }), '{"10":1,"9":2,"Z":5}');
  assert.equal(marshal(go.any, new OrderedObject([['b', 1], ['a', 2]])), '{"b":1,"a":2}');
  assert.equal(marshal(go.any, [new GoTyped(vecInner, { a: 'x', b: 0 })]), '[{"a":"x"}]');
  assert.equal(marshal(go.any, new Uint8Array([0, 1, 2, 255])), '"AAEC/w=="');
  assert.equal(marshal(go.any, 12345678901234567890n), '12345678901234567890');
});

test('a Date is a time.Time (UTC, millisecond precision); an RFC 3339 string is normalized', { timeout: 10_000 }, () => {
  assert.equal(marshal(go.time, new Date(Date.UTC(2026, 11, 4, 1, 2, 3, 120))), '"2026-12-04T01:02:03.12Z"');
  assert.equal(formatTime('2026-12-04T01:02:03.000Z'), '2026-12-04T01:02:03Z');
  assert.equal(marshal(go.time, undefined as unknown as string), '"0001-01-01T00:00:00Z"');
  assert.throws(() => formatTime('2026-12-04 01:02:03'), GoJSONError);
});

test('a lone UTF-16 surrogate is written \\ufffd (an invalid byte of a Go string decoded with the surrogate escape)', { timeout: 10_000 }, () => {
  assert.equal(quote('a\ud800b'), '"a\\ufffdb"');
  assert.equal(quote('\udc00'), '"\\ufffd"');
  assert.equal(quote('😀'), '"😀"');
  // an escaped backslash before "ud800" is text, not a surrogate's escape
  assert.equal(quote('\\ud800'), '"\\\\ud800"');
  assert.equal(marshal(go.any, parseOrdered('"\\ud800x"')), '"\\ufffdx"');
});

test('what Go cannot encode is an error, not a guess', { timeout: 10_000 }, () => {
  assert.throws(() => marshal(go.float64, Infinity), GoJSONError);
  assert.throws(() => marshal(go.string, null as unknown as string), GoJSONError);
  assert.throws(() => marshal(go.uint, -1), GoJSONError);
  assert.throws(() => marshal(go.int, 1.5), GoJSONError);
  assert.throws(() => marshal(go.raw, new GoRawJSON('{"a":')), GoJSONError);
  assert.throws(() => marshal(go.raw, new GoRawJSON('')), GoJSONError);
  assert.throws(() => decode(go.int, '"1"'), GoJSONError);
  assert.throws(() => decode(go.int, '{"a":1'), GoJSONError);
});

// ---- what a bare JSON.stringify / JSON.parse would get wrong ----------------

test('int64 extremes stay exact both ways (a JS number would round them)', { timeout: 10_000 }, () => {
  assert.equal(marshal(go.int, 9223372036854775807n), '9223372036854775807');
  assert.equal(marshal(go.int, -9223372036854775808n), '-9223372036854775808');
  assert.equal(marshal(go.uint, 18446744073709551615n), '18446744073709551615');
  assert.equal(decode(go.int, '9223372036854775807'), 9223372036854775807n);
  assert.equal(decode(go.uint, '18446744073709551615'), 18446744073709551615n);
  assert.equal(decode(go.int, '9007199254740991'), 9007199254740991);
  assert.throws(() => decode(go.int, '9223372036854775808'), GoJSONError);
  const s = '{"a":9007199254740993,"b":[-9223372036854775808]}';
  assert.equal(marshal(go.any, parseOrdered(s)), s);
  assert.notEqual(JSON.stringify(JSON.parse(s)), s);
});

test('a Buffer is []byte (base64) or a Go string’s bytes, never {"type":"Buffer"}', { timeout: 10_000 }, () => {
  assert.equal(marshal(go.bytes, Buffer.from('hi')), '"aGk="');
  assert.equal(marshal(go.any, { b: Buffer.from([0, 1]) }), '{"b":"AAE="}');
  assert.equal(marshal(go.string, Buffer.from([0x61, 0xff, 0x3c]) as unknown as string), '"a\\ufffd\\u003c"');
  assert.deepEqual(decode(go.bytes, '"aGk="'), new Uint8Array([0x68, 0x69]));
  assert.equal(JSON.stringify({ b: Buffer.from([0, 1]) }), '{"b":{"type":"Buffer","data":[0,1]}}');
});

test('NaN and the infinities are an error, never null', { timeout: 10_000 }, () => {
  assert.throws(() => marshal(go.float64, NaN), GoJSONError);
  assert.throws(() => marshal(go.any, [NaN]), GoJSONError);
  assert.throws(() => marshal(go.any, { x: -Infinity }), GoJSONError);
  assert.throws(() => decode(go.float64, '1e400'), GoJSONError);
  assert.equal(JSON.stringify([NaN]), '[null]');
});

test('json.Indent: leading space dropped, trailing kept, empty containers compact, strings untouched', { timeout: 10_000 }, () => {
  assert.equal(indent(' {"a":[],"b":{},"c":[1,{"d":"x, y: {z}"}]}\n', '', '  '), '{\n  "a": [],\n  "b": {},\n  "c": [\n    1,\n    {\n      "d": "x, y: {z}"\n    }\n  ]\n}\n');
  assert.equal(indent('"a\\"b"', '>', '\t'), '"a\\"b"');
  assert.equal(indent('{ "a" : [ ] , "b\\\\" : { } }', '', ' '), '{\n "a": [],\n "b\\\\": {}\n}');
});

test('parseOrdered keeps key order and big integers exactly; a RawMessage keeps its source text', { timeout: 10_000 }, () => {
  const s = '{"z":1,"10":2,"a":12345678901234567890,"f":1e+21,"g":-0,"h":0.000001}';
  assert.equal(marshal(go.any, parseOrdered(s)), s);
  assert.equal(marshal(go.float64, 1e21), '1e+21');
  const raw = decode(go.map(go.raw), '{"k": [1, 2.50, {"b":1, "a":"<\\/x>"}], "n" :12345678901234567890}') as Record<string, GoRawJSON>;
  assert.equal(raw['k']!.text, '[1, 2.50, {"b":1, "a":"<\\/x>"}]');
  assert.equal(raw['n']!.text, '12345678901234567890');
});

test('the --json envelope is api.Error json.Marshal-ed on one line; exit codes follow the code', { timeout: 10_000 }, () => {
  assert.equal(envelopeLine({ code: 'DAEMON-403', detail: 'a <step> & more' }), '{"code":"DAEMON-403","detail":"a \\u003cstep\\u003e \\u0026 more"}\n');
  assert.equal(envelopeLine({ code: 'CORE-409', extra: new GoRawJSON('{"holder": "x"}') }), '{"code":"CORE-409","extra":{"holder":"x"}}\n');
  assert.equal(marshal(api.Error, { code: 'X' }), '{"code":"X"}');
  for (const c of ERROR_CODE_TABLE) {
    assert.equal(httpStatusOf(c.code), c.httpStatus, c.code);
    assert.equal(httpStatusOf(c.code) >= 500 ? 2 : 1, c.httpStatus >= 500 ? 2 : 1, c.code);
  }
  assert.equal(httpStatusOf('WEIRD'), 500);
  assert.equal(httpStatusOf('X-399'), 500);
});

// ---- one named case per Go encoding rule ------------------------------------
// Each expectation is Go's own output (a vector of gojson-vectors.json, or the
// rule spelled out on a two-field struct). scripts/check-mutants.ts breaks
// gojson.ts one rule at a time and requires the matching "rule:" test to go
// red (node scripts/check-mutants.ts).

const vec = (section: string, name: string) => {
  const v = vectors[section].find((x: any) => x.name === name || x.in === name);
  assert.ok(v, `${section}/${name}`);
  return v;
};

test('rule: field order — struct fields in declaration order (embedded flattened in place), never sorted', { timeout: 10_000 }, () => {
  const v = vec('structs', 'full');
  assert.equal(marshal(vecAll, decode(vecAll, v.in)), marshal(go.any, withoutDropped(v.marshal)));
  const za = go.struct<{ z: number; a: number }>('za', () => [go.field('z', go.int), go.field('a', go.int)]);
  assert.equal(marshal(za, { z: 1, a: 2 }), '{"z":1,"a":2}');
});

test('rule: omitempty — empty per kind is dropped (-0 too); a struct or a non-nil pointer to "" never is', { timeout: 10_000 }, () => {
  for (const name of ['zero', 'empty-not-nil']) {
    const v = vec('structs', name);
    assert.equal(marshal(vecAll, decode(vecAll, v.in)), marshal(go.any, withoutDropped(v.marshal)), name);
  }
  const fo = go.struct<{ f: number }>('fo', () => [go.field('f', go.float64, 'omitempty')]);
  assert.equal(marshal(fo, { f: -0 }), '{}');
});

test('rule: HTML escaping — < > & written \\u003c \\u003e \\u0026, literal under SetEscapeHTML(false)', { timeout: 10_000 }, () => {
  const v = vec('strings', 'html');
  const s = Buffer.from(v.bytes_b64, 'base64').toString('utf8');
  assert.equal(marshal(go.string, s), v.html);
  assert.equal(marshal(go.string, s, { escapeHTML: false }), v.nohtml);
});

test('rule: U+2028/U+2029 — always escaped in a string; in a RawMessage only when escaping HTML', { timeout: 10_000 }, () => {
  const v = vec('strings', 'line-separators');
  const s = Buffer.from(v.bytes_b64, 'base64').toString('utf8');
  assert.equal(marshal(go.string, s), v.html);
  assert.equal(marshal(go.string, s, { escapeHTML: false }), v.nohtml);
  const c = vectors.compact[0];
  assert.equal(marshal(go.raw, new GoRawJSON(c.in)), c.html);
  assert.equal(marshal(go.raw, new GoRawJSON(c.in), { escapeHTML: false }), c.nohtml);
});

test('rule: time.Time — RFC3339Nano (fraction without trailing zeros, Z for a zero offset, zero time 0001-01-01T00:00:00Z)', { timeout: 10_000 }, () => {
  for (const name of ['2026-12-04T01:02:03.100Z', '2026-12-04T01:02:03+00:00', '2026-12-04T01:02:03.5-00:00', '2026-12-04T01:02:03.123456789+08:00']) {
    const v = vec('times', name);
    assert.equal(marshal(go.time, v.in), v.out, name);
  }
  assert.equal(marshal(go.time, undefined as unknown as string), '"0001-01-01T00:00:00Z"');
});

test('rule: nil slice/map — null; an empty one — [] / {}', { timeout: 10_000 }, () => {
  assert.equal(marshal(go.slice(go.string), null), 'null');
  assert.equal(marshal(go.slice(go.string), []), '[]');
  assert.equal(marshal(go.map(go.int), null), 'null');
  assert.equal(marshal(go.map(go.int), {}), '{}');
  const zero = marshal(vecAll, decode(vecAll, vec('structs', 'zero').in));
  assert.equal(zero, marshal(go.any, withoutDropped(vec('structs', 'zero').marshal)));
  assert.match(zero, /"sl":null,.*"m":null/);
  assert.match(vec('structs', 'empty-not-nil').marshal, /"sl":\[\],.*"m":\{\}/);
});

test('rule: map keys — sorted by UTF-8 bytes (code points), not UTF-16 units', { timeout: 10_000 }, () => {
  const v = vectors.maps[0];
  assert.equal(marshal(go.map(go.int), decode(go.map(go.int), v.in)), v.html);
});

test('rule: floats — ES6 shortest form, Go cutoffs, -0 kept', { timeout: 10_000 }, () => {
  for (const v of vectors.numbers.filter((x: any) => x.type === 'float64')) assert.equal(marshal(go.float64, Number(v.in)), v.out, `float64 ${v.in}`);
});

// ---- the review's cases (conformance/go/gojsonvec: caseVec, bitsVec) --------

const decXY = go.struct('gojsonvec.decXY', () => [go.field('x', go.int), go.field('y', go.int)]);
const caseTypes: Record<string, GoType<any>> = {
  decMerge: go.struct('gojsonvec.decMerge', () => [
    go.field('a', decXY),
    go.field('p', go.ptr(decXY)),
    go.field('m', go.map(go.int)),
    go.field('l', go.slice(go.int)),
    go.field('s', go.slice(decXY)),
    go.field('ms', go.map(decXY)),
  ]),
  decInt: go.struct('gojsonvec.decInt', () => [go.field('n', go.int)]),
  decUint: go.struct('gojsonvec.decUint', () => [go.field('n', go.uint)]),
  decF64: go.struct('gojsonvec.decF64', () => [go.field('f', go.float64)]),
  mapInt: go.map(go.int),
  decTime: go.struct('gojsonvec.decTime', () => [go.field('t', go.time)]),
  decFold: go.struct('gojsonvec.decFold', () => [go.field('s', go.int), go.field('k', go.int), go.field('i', go.int)]),
  decBytes: go.struct('gojsonvec.decBytes', () => [go.field('b', go.bytes)]),
};
// the dropped options' cases (float32, `,string`, omitzero)
const NOT_REPLAYED = new Set(['vecStrOpt', 'decStr', 'decZT', 'decF32', 'float32-encode']);

function outcome(fn: () => string): string {
  try {
    return fn();
  } catch (e) {
    if (!(e instanceof GoJSONError)) throw e;
    return 'ERROR';
  }
}

test('Go vectors: decode strictness, duplicate keys, null map values, case folding, dates, indent validation', { timeout: 10_000 }, () => {
  assert.ok(vectors.cases.length >= 45);
  const bad: string[] = [];
  let n = 0;
  for (const c of vectors.cases) {
    if (NOT_REPLAYED.has(c.type)) continue;
    let got: string;
    if (c.type === 'indent') got = outcome(() => indent(c.in, '', '\t'));
    else {
      const t = caseTypes[c.type];
      assert.ok(t, c.type);
      got = outcome(() => marshal(t, decode(t, c.in)));
    }
    n++;
    const want = c.error ? 'ERROR' : c.out;
    if (got !== want) bad.push(`${c.type} ${c.in}: Go ${c.error ? 'error (' + c.out + ')' : want}, TS ${got}`);
  }
  assert.deepEqual(bad, []);
  assert.ok(n >= 30, `${n} cases replayed`);
});

test('Go vectors: float64 by bits (1500 random)', { timeout: 10_000 }, () => {
  const dv = new DataView(new ArrayBuffer(8));
  const bad: string[] = [];
  let n = 0;
  for (const v of vectors.floats) {
    if (v.type !== 'float64') continue;
    dv.setBigUint64(0, BigInt('0x' + v.bits));
    const got = marshal(go.float64, dv.getFloat64(0));
    if (got !== v.out) bad.push(`${v.bits}: Go ${v.out}, TS ${got}`);
    n++;
  }
  assert.ok(n >= 1500);
  assert.deepEqual(bad, []);
});
