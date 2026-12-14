import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkWriterKindConsistency, readMemory, recall } from '../src/index.ts';

/** One op's context as the tests build it: the identity and the station's task memory face. */
type Ctx = Parameters<typeof readMemory>[0];

test('a task reads memory metadata without rounding or reordering its raw JSON', async () => {
  const meta = '{"z":["},", 9007199254740993],"a":1.00}';
  const station: Ctx['station'] = async () => Buffer.from(`{"Meta":${meta},"content":"正文"}`);
  const ctx = { identity: { user: '', task: 't' }, station } as Ctx;
  const got = await readMemory(ctx, 'mem_a');
  assert.equal(got.meta?.toString(), meta);
  assert.equal(got.body.toString(), '正文');
});

test('a filtered recall checks every row of its answer before showing any', () => {
  assert.throws(() => checkWriterKindConsistency(Buffer.from('{"items":[{"id":"a","writer_kind":"step"},{"id":"b"}]}'), 'step'), /memory b is not a step write/);
  assert.throws(() => checkWriterKindConsistency(Buffer.from('{"items":[{"id":1,"writer_kind":"step"}]}'), 'step'), /not a memory page/);
});

test('task recall preserves the station query spelling and sort order', async () => {
  let query: unknown;
  const ctx = { identity: { task: 't' }, station: async (_op, input) => { query = input?.query; return Buffer.from('{}'); } } as Ctx;
  await recall(ctx, { project: 'p', q: 'x+ ~', type: 'experience.*', limit: 5, tags: 'a,b', any: true });
  assert.equal(query, 'limit=5&match=any&project=p&q=x%2B+~&tags=a%2Cb&type=experience.%2A');
});
