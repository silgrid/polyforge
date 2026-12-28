import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decode, go } from '@polyforge/contract/host';
import { emit, finish, finishRead, memoryHits, printJSON, printTable, renderMemories, truncate } from '../../src/render/index.ts';
import { Sink } from '../helpers.ts';

test('render: renderMemories reproduces the Go memory table (two goldens)', { timeout: 10_000 }, () => {
  const page = memoryHits('{"items":[{"id":"mem_1","type":"experience.debug","title":"sqlite busy","content_excerpt":"x"}],"total":1}');
  const w = new Sink();
  renderMemories(w, page.items ?? []);
  assert.equal(w.text(), 'ID     TYPE              AUTHOR  WRITER  SUMMARY      UPDATED  TAGS\n-----  ----------------  ------  ------  -----------  -------  ----\nmem_1  experience.debug  -       -       sqlite busy           -\n');
  const e = new Sink();
  renderMemories(e, []);
  assert.equal(e.text(), 'ID  TYPE  AUTHOR  WRITER  SUMMARY  UPDATED  TAGS\n--  ----  ------  ------  -------  -------  ----\n');
});

test('render: printTable aligns by display width, a Chinese character two columns; truncate cuts characters', { timeout: 10_000 }, () => {
  const w = new Sink();
  printTable(w, ['A', 'B'], [['é', 'x'], ['排队（中）', 'y'], ['abc', '']]);
  assert.equal(w.text(), 'A           B\n----------  -\né           x\n排队（中）  y\nabc\n');
  assert.equal(truncate('héllo wörld', 5), 'héll…');
  assert.equal(truncate('abc', 3), 'abc');
  assert.equal(truncate('abc', 1), 'a');
});

test('render: printJSON is json.Indent; not JSON prints as is', { timeout: 10_000 }, () => {
  const w = new Sink();
  printJSON(w, Buffer.from('{"a":[1,{"b":null}],"c":"<&>"}'));
  assert.equal(w.text(), '{\n  "a": [\n    1,\n    {\n      "b": null\n    }\n  ],\n  "c": "<&>"\n}\n');
  const x = new Sink();
  printJSON(x, Buffer.from('<html>bad</html>'));
  assert.equal(x.text(), '<html>bad</html>\n');
});

test('render: --json hands the raw body through (a newline added when missing); human renders decode', { timeout: 10_000 }, () => {
  const raw = Buffer.from('{ "z":1,  "a" :2 }');
  const j = { json: true, stdout: new Sink() };
  finish(j, raw, () => assert.fail('no human output under --json'));
  emit(j, Buffer.from('[]\n'));
  assert.equal(j.stdout.text(), '{ "z":1,  "a" :2 }\n[]\n');
  const h = { json: false, stdout: new Sink() };
  const T = go.struct<{ a?: number }>('t', () => [go.field('a', go.int)]);
  const read = (source: string) => decode(T, source);
  finishRead(h, raw, read, (v) => h.stdout.write(`a=${v.a}\n`));
  finishRead(h, Buffer.from('not json'), read, () => assert.fail('a body that does not decode renders nothing'));
  finishRead(h, Buffer.from('[1]'), read, () => true, true);
  assert.equal(h.stdout.text(), 'a=2\n[\n  1\n]\n');
});
