import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeMemoryMeta, memoryJSONWithContent, memoryWriterLine, readMemory, recall } from '../src/index.ts';

type Ctx = Parameters<typeof readMemory>[0];

test('a task reads metadata and body from one answer', async () => {
  const meta = { z: ['},', 1], title: null, writer_details: { step: 'code' } };
  const station: Ctx['station'] = async () => Buffer.from(JSON.stringify({ meta, content: '正文' }));
  const ctx = { identity: { user: '', task: 't' }, station } as Ctx;
  const got = await readMemory(ctx, 'mem_a');
  assert.deepEqual(JSON.parse(String(got.meta)), meta);
  assert.equal(got.body.toString(), '正文');
  assert.deepEqual(JSON.parse(String(memoryJSONWithContent(got.meta, got.body))), { ...meta, content: '正文' });
});

test('the metadata of a memory is read by field, its writer on one line', () => {
  const read = (text: string) => decodeMemoryMeta(Buffer.from(text));
  const view = read('{"id":"mem_1","title":null,"writer_kind":"step","writer_details":{"wi":"wi_1","n":3,"model":null,"o":{"a":1}},"content_len":5,"later":1}');
  assert.deepEqual([view.id, view.title, view.content_len], ['mem_1', undefined, 5]);
  assert.equal(memoryWriterLine(view.writer_kind, view.writer_details), 'step (n=3, o={"a":1}, wi=wi_1)');
  assert.equal(memoryWriterLine(read('{"writer_kind":null}').writer_kind, undefined), '-');
  assert.throws(() => read('{"content_len":1.5}'), { message: 'memory show: metadata decode: content_len: expected an integer, got a number' });
  assert.throws(() => memoryJSONWithContent(Buffer.from('[]'), Buffer.from('')), /metadata is not a JSON object/);
});

test('task recall preserves the station query spelling and sort order', async () => {
  let query: unknown;
  const ctx = { identity: { task: 't' }, station: async (_op, input) => { query = input?.query; return Buffer.from('{}'); } } as Ctx;
  await recall(ctx, { project: 'p', q: 'x+ ~', type: 'experience.*', limit: 5, tags: 'a,b', any: true });
  assert.equal(query, 'limit=5&match=any&project=p&q=x%2B+~&tags=a%2Cb&type=experience.%2A');
});
