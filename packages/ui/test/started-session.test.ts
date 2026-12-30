import assert from 'node:assert/strict';
import { test } from 'node:test';
import { letterText, type Transport } from '@polyforge/contract';
import { readSession, resultNotice } from '../src/session/started-session.ts';

const started = new Map([['s1', '看改动']]);
const status = (words: string) => {
  const text = letterText({ id: 'result:l1', from: 'session:s1', source: 'agent', sender: { own: true, name: '看改动' } }, words);
  return /`s1` (\w+): /.exec(resultNotice({ role: 'user', text }, started)!.text)?.[1];
};

test('a conclusion of a session whose models all failed is a failed one, whatever the errors look like', () => {
  const error = 'opus：API Error 500\n\n{"type":"overloaded"}\n\n请稍后再试\ngpt-6.3：额度用完了';
  for (const words of [`${error}\n没有换模型：停不下来`, `${error}\n没有换模型：停不下来\n\n停下前写到：\n\n看到一半`, `几个模型都用不了：\n${error}`]) {
    assert.equal(status(words), 'failed', words);
    assert.equal(status(words.replaceAll('\n', '\r\n')), 'failed', `CRLF ${words}`);
  }
  assert.equal(status(`第 1 件：做完了\n\n第 2 件：${error}\n没有换模型：停不下来`), 'failed');
  assert.equal(status('看完了，没有问题。\n\n文案「没有换模型：」用得对。'), 'completed');
});

test('what a session was sent is known further back than the page of its history goes', async () => {
  const history = { messages: [{ role: 'user', text: '还在吗', requestId: 'r2', entryId: 'e90' }], tools: [], entryIds: ['e90'], hasMore: true,
    turns: [{ entryId: 'e1', text: '看改动', requestId: 'r1' }, { entryId: 'e90', text: '还在吗', requestId: 'r2' }] };
  const transport = { call: async () => history } as unknown as Transport;
  assert.ok((await readSession(transport, { key: 'k', id: 's1' })).requests?.includes('r1'));
});
