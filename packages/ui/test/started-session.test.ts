import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Transport } from '@polyforge/contract';
import { readSession } from '../src/session/started-session.ts';

test('what a session was sent is known further back than the page of its history goes', async () => {
  const history = { messages: [{ role: 'user', text: '还在吗', requestId: 'r2', entryId: 'e90' }], tools: [], entryIds: ['e90'], hasMore: true,
    turns: [{ entryId: 'e1', text: '看改动', requestId: 'r1' }, { entryId: 'e90', text: '还在吗', requestId: 'r2' }] };
  const transport = { call: async () => history } as unknown as Transport;
  assert.ok((await readSession(transport, { key: 'k', id: 's1' })).requestIds?.includes('r1'));
});
