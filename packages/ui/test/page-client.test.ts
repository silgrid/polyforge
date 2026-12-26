import assert from 'node:assert/strict';
import test from 'node:test';
import { PageClient } from '@polyforge/contract';
import { pageFetch } from '@polyforge/ui/kit/requests';

test('page requests carry the declared method, escaped segments, repeated filters and cancellation', async () => {
  const signal = new AbortController().signal;
  const calls: string[] = [];
  const send = async (url: string, init: RequestInit) => {
    assert.equal(init.signal, signal);
    calls.push(`${init.method} ${url}`);
    return Response.json({});
  };
  await pageFetch('/api/team-messages/a%2Fb?x=1&x=2', { signal }, send);
  await pageFetch('/api/settings/users', { signal, method: 'POST', body: '{}' }, send);
  await assert.rejects(pageFetch('/api/missing', { signal }, send), /GET/);
  await assert.rejects(pageFetch('/msg/ack', { signal, method: 'POST' }, send), /POST/);
  assert.deepEqual(calls, ['GET /api/team-messages/a%2Fb?x=1&x=2', 'POST /api/settings/users']);
});

test('a read back to a turn has 65 seconds, any other history read 25', async () => {
  const calls: [string, number | undefined][] = [];
  const client = new PageClient(async ({ path, timeoutMs }) => {
    calls.push([path, timeoutMs]);
    return Response.json({ sessionId: 's', before: path.includes('/context') ? 'row-9' : undefined, context: { messages: [], entryIds: [], hasMore: false } });
  });
  await client.history('s');
  await client.history('s', 'row-9');
  await client.history('s', 'row-9', undefined, 'row-2');
  assert.deepEqual(calls, [['/api/sessions/s?tail=50', 25_000], ['/api/sessions/s/context?tail=50&before=row-9', 25_000],
    ['/api/sessions/s/context?tail=50&before=row-9&from=row-2', 65_000]]);
});
