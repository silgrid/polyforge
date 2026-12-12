// carries: apps/desktop/src/renderer/history-reuse.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reuseHistory } from '../src/renderer/history-reuse.ts';
import type { History } from '../../../packages/contract/src/index.ts';

const read = (texts: string[], tools: History['tools'] = []): History => ({
  messages: texts.map((text, index) => ({ role: index % 2 ? 'assistant' : 'user', text, entryId: `e${index}` })),
  tools, entryIds: texts.map((_, index) => `e${index}`), hasMore: false,
});

test('a history read again keeps the objects of the rows it did not change, and only those', () => {
  const previous = read(['问', '答']);
  const next = read(['问', '答（改）', '再问']);
  const kept = reuseHistory(previous, next);
  assert.equal(kept.messages[0], previous.messages[0]);
  assert.notEqual(kept.messages[1], previous.messages[1]);
  assert.equal(kept.messages[1], next.messages[1]);
  assert.equal(kept.messages[2], next.messages[2]);
  assert.deepEqual(kept, next);
});

test('a read that changes nothing keeps the lists themselves', () => {
  const tool = { key: 'k1', entryId: 'e1', name: 'Bash', status: 'done' } as unknown as History['tools'][number];
  const previous = read(['问', '答'], [tool]);
  const kept = reuseHistory(previous, read(['问', '答'], [{ ...tool }]));
  assert.equal(kept.messages, previous.messages);
  assert.equal(kept.tools, previous.tools);
  // A call's new result is a new object, the list a new list.
  const ended = reuseHistory(previous, read(['问', '答'], [{ ...tool, result: '完成' } as History['tools'][number]]));
  assert.notEqual(ended.tools, previous.tools);
  assert.equal(ended.messages, previous.messages);
});

test('a message without an entry ID is never taken for another', () => {
  const previous: History = { ...read(['问']), messages: [{ role: 'user', text: '问' }] };
  const next: History = { ...read(['问']), messages: [{ role: 'user', text: '问' }] };
  assert.equal(reuseHistory(previous, next).messages[0], next.messages[0]);
});
