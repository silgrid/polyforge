import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkWriterKindConsistency, pageCursor, readMemory, recall, type WorkContext } from '../src/index.ts';

test('a task reads memory metadata without rounding or reordering its raw JSON', async () => {
  const meta = '{"z":["},", 9007199254740993],"a":1.00}';
  const station: WorkContext['station'] = async () => Buffer.from(`{"Meta":${meta},"content":"正文"}`);
  const ctx = { identity: { user: '', task: 't' }, station } as WorkContext;
  const got = await readMemory(ctx, 'mem_a');
  assert.equal(got.meta?.toString(), meta);
  assert.equal(got.body.toString(), '正文');
});

test('a filtered recall checks every row and keeps repeated cursor fields in order', () => {
  assert.equal(pageCursor(Buffer.from('{"next_cursor":"c","NEXT_CURSOR":null}')), undefined);
  assert.equal(pageCursor(Buffer.from('{"NEXT_CURSOR":""}')), '');
  assert.throws(() => checkWriterKindConsistency(Buffer.from('{"items":[{"id":"a","writer_kind":"step"},{"id":"b"}]}'), 'step'), /memory b is not a step write/);
  assert.throws(() => checkWriterKindConsistency(Buffer.from('{"items":[{"id":1,"writer_kind":"step"}]}'), 'step'), /not a memory page/);
});

test('task recall preserves the station query spelling and sort order', async () => {
  let query: unknown;
  const ctx = { identity: { task: 't' }, station: async (_op, input) => { query = input?.query; return Buffer.from('{}'); } } as WorkContext;
  await recall(ctx, { project: 'p', q: 'x+ ~', type: 'experience.*', limit: 5, tags: 'a,b', any: true });
  assert.equal(query, 'limit=5&match=any&project=p&q=x%2B+~&tags=a%2Cb&type=experience.%2A');
});
