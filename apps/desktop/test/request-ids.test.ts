// carries: packages/ui/src/kit/requests/page-transport.ts, packages/contract/src/wire/client/page-client.ts packages/ui/src/kit/connection-status.ts
import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import { AnswerLost, CommandOutcomeUnknown } from '@polyforge/contract';
import { connectionSnapshot, requestAnswered, retryConnections } from '@polyforge/ui/kit/browser';
import { PageTransport } from '@polyforge/ui/kit/requests';

afterEach(requestAnswered);

type Seen = { method: string; path: string; key: string | null };

function host(answer: (seen: Seen, index: number) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const item = { method: init?.method ?? 'GET', path: new URL(String(input)).pathname, key: new Headers(init?.headers).get('idempotency-key') };
    seen.push(item);
    return answer(item, seen.length - 1);
  };
  return { seen, fetchImpl };
}

test('every write carries its own Idempotency-Key, a read none; the repeat after a renewed login keeps the key', async () => {
  let renewed = 0;
  const { seen, fetchImpl } = host((item, index) => index === 2
    ? Response.json({ error: 'login', accepted: false }, { status: 401 })
    : item.path === '/api/sessions' ? Response.json({ sessions: [] }) : Response.json({ success: true }));
  const api = new PageTransport('https://station.example', false, fetchImpl, async () => { renewed++; });
  await api.list();
  await api.command('s1', { type: 'abort' });
  await api.command('s1', { type: 'abort' });
  await api.command('s1', { type: 'prompt', message: 'chosen' }, 'chosen-key');
  assert.equal(renewed, 1);
  assert.equal(seen[0].key, null);
  const keys = seen.slice(1).map(item => item.key);
  assert.ok(keys.every(key => key && /^[A-Za-z0-9_-]{1,128}$/.test(key)), JSON.stringify(keys));
  assert.notEqual(keys[0], keys[1]);
  assert.equal(keys[1], keys[2], 'the request sent again after the new login');
  assert.equal(keys[3], 'chosen-key');
  api.close();
});

test('a command whose answer never came is AnswerLost; a host failure answer stays a plain unknown outcome', async () => {
  const lost = new PageTransport('https://station.example', false, async () => { throw new TypeError('fetch failed'); });
  await assert.rejects(lost.command('s1', { type: 'prompt', message: 'x' }), error => error instanceof AnswerLost);
  lost.close();
  const proxy = new PageTransport('https://station.example', false, async () => new Response('bad gateway', { status: 502 }));
  await assert.rejects(proxy.command('s1', { type: 'prompt', message: 'x' }), error => error instanceof AnswerLost);
  proxy.close();
  const failed = new PageTransport('https://station.example', false, async () => Response.json({ error: 'boom' }, { status: 500 }));
  await assert.rejects(failed.command('s1', { type: 'prompt', message: 'x' }),
    error => error instanceof CommandOutcomeUnknown && !(error instanceof AnswerLost));
  failed.close();
});

test('a request that gets no answer takes the request link down; any answer brings it up; its retry asks the host', async () => {
  let online = false;
  const { seen, fetchImpl } = host(() => {
    if (!online) throw new TypeError('fetch failed');
    return Response.json({ enabled: true, authenticated: true, sessions: [] });
  });
  const api = new PageTransport('https://station.example', false, fetchImpl);
  await assert.rejects(api.list());
  assert.deepEqual(connectionSnapshot().sources, ['request']);
  // The caller's own abort is not the network.
  const caller = new PageTransport('https://station.example', false, async (_input, init) => {
    await new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)));
    return new Response();
  });
  const abort = new AbortController();
  const read = caller.workspaces(abort.signal);
  abort.abort();
  await assert.rejects(read);
  assert.deepEqual(connectionSnapshot().sources, ['request']);
  caller.close();
  online = true;
  const before = seen.length;
  retryConnections();
  for (let i = 0; i < 20 && connectionSnapshot().down; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(connectionSnapshot().down, false);
  assert.deepEqual(seen.slice(before).map(item => `${item.method} ${item.path}`), ['GET /api/web-auth']);
  // A closed client takes its link with it.
  online = false;
  await assert.rejects(api.list());
  assert.equal(connectionSnapshot().down, true);
  api.close();
  assert.equal(connectionSnapshot().down, false);
});
