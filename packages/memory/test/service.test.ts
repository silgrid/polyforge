import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PfError } from '@polyforge/kernel';
import { createMemoryService, type MemorySource } from '../src/memory.ts';

const pair = { profile: 'home', workspace: '/fixture', project: 'one' };
const scope = { pairs: async () => [pair] };
const user = { kind: 'user' } as const;
const query = () => new URLSearchParams('profile=home&project=one');
const signal = new AbortController().signal;
const source: MemorySource = {
  recall: async () => ({ items: [] }),
  project: async () => ({ id: 'prj_first', name: 'one' }),
  show: async () => ({ id: 'mem_a', project_id: 'prj_other', content: 'private' }),
};

test('only authorized pairs can recall and only the selected project can release a body', async () => {
  let calls = 0;
  const memory = createMemoryService({ ...source, recall: async () => { calls++; return {}; } }, scope);
  for (const [suffix, code] of [['&project=two', 'HTTP-400'], ['&q=-x', 'HTTP-400'], ['&q=test&cursor=abc', 'HTTP-400']]) {
    await assert.rejects(async () => memory(user, { query: new URLSearchParams(query() + suffix) }, signal), { code });
  }
  const foreign = query();
  foreign.set('project', 'two');
  await assert.rejects(async () => memory(user, { query: foreign }, signal), { code: 'HTTP-403' });
  await assert.rejects(async () => memory(user, { query: query(), id: 'mem_a' }, signal), { code: 'HTTP-404' });
  assert.equal(calls, 0);
});

test('browse projects only UI fields and propagates cancellation instead of reporting a refusal', async () => {
  const controller = new AbortController();
  const memory = createMemoryService({ ...source, recall: async (at, input, abort) => {
    assert.equal(at.cwd, pair.workspace);
    assert.equal(input.limit, 20);
    if (abort === controller.signal) { controller.abort(); throw abort.reason; }
    return { items: [{ id: 'mem_a', title: ' first ', type: 'fact', updated_at: 'then', content: 'private' }], next_cursor: 'more' };
  } }, scope);
  assert.deepEqual(await memory(user, { query: query() }, signal), {
    pair, pairs: [pair], items: [{ id: 'mem_a', title: 'first', project: 'one', type: 'fact', updatedAt: 'then' }], nextCursor: 'more',
  });
  await assert.rejects(async () => memory(user, { query: query() }, controller.signal), { name: 'AbortError' });
});

test('an unavailable scope distinguishes a list from a detail', async () => {
  const memory = createMemoryService(source, { pairs: async () => undefined });
  const list = await memory(user, { query: query() }, signal);
  assert.equal(list.pair, null);
  assert.deepEqual(list.items, []);
  await assert.rejects(async () => memory(user, { query: query(), id: 'mem_a' }, signal),
    error => error instanceof PfError && error.httpStatus === 503 && error.detail === list.unavailable);
});
