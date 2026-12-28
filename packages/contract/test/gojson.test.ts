import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GoRawJSON, httpStatusOf } from '@polyforge/kernel';
import { ERROR_CODE_TABLE, GoTyped, api, decode, envelopeLine, formatTime, go, marshal, rawMembers, replyCount, replyString } from '../index.ts';

const Inner = go.struct<{ a?: string; b?: number }>('Inner', () => [go.field('a', go.string), go.field('b', go.int, 'omitempty')]);
const kinds = {
  text: go.string, count: go.int, rate: go.float64, on: go.bool, at: go.time, took: go.duration, by: go.bytes,
  ref: go.ptr(go.string), list: go.slice(go.string), map: go.map(go.int), any: go.any, raw: go.raw, inner: Inner, rows: go.slice(Inner),
};
const Row = go.struct<Record<string, unknown>>('Row', () => Object.entries(kinds).map(([k, t]) => go.field(k, t)));
const Sparse = go.struct<Record<string, unknown>>('Sparse', () => Object.entries(kinds).map(([k, t]) => go.field(k, t, 'omitempty')));
const written = (...args: Parameters<typeof marshal>) => JSON.parse(marshal(...args));

test('an unset field is written as its zero value, in the type\'s order', () => {
  const zero = '{"text":"","count":0,"rate":0,"on":false,"at":"0001-01-01T00:00:00Z","took":0,"by":null,"ref":null,"list":null,"map":null,'
    + '"any":null,"raw":null,"inner":{"a":""},"rows":null}';
  assert.equal(marshal(Row, {}), zero);
  assert.equal(marshal(Row, { rows: undefined, unnamed: 1 }), zero, 'a field the type does not name is not written');
  assert.deepEqual(written(go.map(go.int), { a: undefined, b: 1 }), { b: 1 });
});

test('a field marked omitempty is left out when empty, but for a time, a struct, a null raw value and what a pointer points to', () => {
  const kept = { at: '0001-01-01T00:00:00Z', inner: { a: '' } };
  assert.deepEqual(written(Sparse, {}), kept);
  assert.deepEqual(written(Sparse, { text: '', count: 0, on: false, by: new Uint8Array(), ref: null, list: [], map: {}, any: null,
    raw: new GoRawJSON('') }), kept);
  assert.deepEqual(written(Sparse, { raw: null }), { ...kept, raw: null });
  for (const value of [null, undefined]) assert.equal(written(api.AttrsWriteRequest, { key: 'k', value }).value, null, 'a null deletes the key');
  const Patch = go.struct<{ repos?: string[] | null }>('Patch', () => [go.field('repos', go.ptr(go.slice(go.string)), 'omitempty')]);
  assert.deepEqual([written(Patch, { repos: [] }), written(Patch, { repos: null }), written(Patch, {})], [{ repos: [] }, {}, {}]);
});

test('bytes travel as base64', () => {
  const T = go.struct<{ by?: Uint8Array | string | null }>('T', () => [go.field('by', go.bytes)]);
  assert.equal(marshal(T, { by: Buffer.from([0, 1, 2, 255]) }), '{"by":"AAEC/w=="}');
  assert.equal(marshal(T, { by: 'AAEC/w==' }), '{"by":"AAEC/w=="}');
  assert.deepEqual(decode(T, '{"by":"AAEC/w=="}'), { by: new Uint8Array([0, 1, 2, 255]) });
});

test('embedded JSON is written as the value it holds, wherever it sits', () => {
  const raw = new GoRawJSON('{"b": [1, {"c": "<"}], "a": null}');
  const value = { b: [1, { c: '<' }], a: null };
  assert.deepEqual(written(Row, { raw }).raw, value);
  assert.deepEqual(written(Row, { any: { deep: [raw] } }).any, { deep: [value] });
  assert.deepEqual(JSON.parse(JSON.stringify({ raw, typed: new GoTyped(Inner, { b: 2 }) })), { raw: value, typed: { a: '', b: 2 } });
  assert.deepEqual(JSON.parse((decode(Row, '{"raw":{"b":[1],"a":"<"}}').raw as GoRawJSON).text), { b: [1], a: '<' });
  assert.throws(() => marshal(go.raw, new GoRawJSON('{"a":')), SyntaxError);
});

test('reading drops the fields the type does not name, takes a name as written, and leaves an absent field out', () => {
  assert.deepEqual(decode(Row, '{"text":"x","later":{"a":1},"Count":3,"inner":{"a":"y","z":0},"rows":[{"b":1,"z":0}]}'),
    { text: 'x', inner: { a: 'y' }, rows: [{ b: 1 }] });
});

test('a null reads as absent where the type takes none, and as null where it does', () => {
  assert.deepEqual(decode(Row, '{"text":null,"count":null,"rate":null,"on":null,"at":null,"took":null,"inner":null}'), {});
  assert.deepEqual(decode(Row, '{"by":null,"ref":null,"list":null,"map":null,"any":null}'), { by: null, ref: null, list: null, map: null, any: null });
  assert.equal(decode(api.Memory, '{"id":"mem_1","work_item_id":null,"title":null}').work_item_id, undefined);
  assert.equal(decode(Row, 'null'), undefined);
});

test('a value of the wrong kind is refused, naming the field, what it wants and what it got', () => {
  for (const [text, message] of [
    ['{"text":1}', 'text: expected a string, got a number'],
    ['{"count":"1"}', 'count: expected an integer, got a string'],
    ['{"count":1.5}', 'count: expected an integer, got a number'],
    ['{"on":"yes"}', 'on: expected a boolean, got a string'],
    ['{"list":{"0":"a"}}', 'list: expected a list, got an object'],
    ['{"map":{"k":"1"}}', 'map.k: expected an integer, got a string'],
    ['{"inner":{"a":["x"]}}', 'inner.a: expected a string, got a list'],
    ['{"rows":[{"a":"x"},{"a":true}]}', 'rows[1].a: expected a string, got a boolean'],
    ['[]', 'expected an object, got a list'],
  ] as const) assert.throws(() => decode(Row, text), { message }, text);
  assert.throws(() => decode(Row, '{"text":'), SyntaxError);
  assert.throws(() => replyString(1), { message: 'expected a string, got a number' });
  assert.throws(() => replyCount('1'), { message: 'expected an integer, got a string' });
});

test('rawMembers: each top-level member by itself; a null document has none', () => {
  const doc = rawMembers('{"a": {"x": [1]}, "b": null}');
  assert.deepEqual([doc.a?.text, doc.b?.text, Object.keys(doc)], ['{"x":[1]}', 'null', ['a', 'b']]);
  assert.deepEqual(Object.keys(rawMembers('null')), []);
  assert.throws(() => rawMembers('[]'), { message: 'expected a JSON object' });
});

test('formatTime: UTC, no trailing zeros in the fraction', () => {
  assert.equal(formatTime(new Date(Date.UTC(2026, 11, 4, 1, 2, 3, 120))), '2026-12-04T01:02:03.12Z');
  assert.equal(formatTime(new Date(Date.UTC(2026, 11, 4, 1, 2, 30))), '2026-12-04T01:02:30Z');
});

test('the --json envelope is api.Error on one line; exit codes follow the code', () => {
  assert.equal(envelopeLine({ code: 'DAEMON-403', detail: 'a <step> & more' }), '{"code":"DAEMON-403","detail":"a <step> & more"}\n');
  assert.equal(envelopeLine({ code: 'CORE-409', extra: new GoRawJSON('{"holder": "x"}') }), '{"code":"CORE-409","extra":{"holder":"x"}}\n');
  for (const c of ERROR_CODE_TABLE) {
    assert.equal(httpStatusOf(c.code), c.httpStatus, c.code);
    assert.equal(httpStatusOf(c.code) >= 500 ? 2 : 1, c.httpStatus >= 500 ? 2 : 1, c.code);
  }
  assert.equal(httpStatusOf('WEIRD'), 500);
  assert.equal(httpStatusOf('X-399'), 500);
});
