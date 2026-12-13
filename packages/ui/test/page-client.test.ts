import assert from 'node:assert/strict';
import test from 'node:test';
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
