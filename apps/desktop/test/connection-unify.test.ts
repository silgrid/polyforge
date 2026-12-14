// carries: packages/ui/src/kit/connection-status.ts, packages/ui/src/kit/host-login.ts, packages/ui/src/kit/requests/page-transport.ts, packages/contract/src/wire/client/page-client.ts, packages/ui/src/session/connection/index.ts
// A lost connection is said once, by the page's connection bar: a read that got no answer (no connection, its own time
// running out, a proxy that could not reach the host) reports to it and tells the place that read to say nothing
// (connectionLost); a refusal the host answered, a lost login and a write whose outcome is unknown stay in place.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ConnectionStatus } from '@polyforge/ui/kit/browser';
import { CommandOutcomeUnknown, HostUnavailable, WriteRefused } from '../../../packages/contract/src/index.ts';
import type { Connection } from '../../../packages/contract/src/index.ts';
import { TimedOut } from '@polyforge/contract';
import { PageTransport } from '@polyforge/ui/kit/requests';
import { Workstation } from '@polyforge/ui/session/connection';
import { connectionLost, HostError, hostJsonFrom, hostText, placeError } from '@polyforge/ui/kit/browser';

type Init = RequestInit & { timeoutMs?: number };
const failure = async (promise: Promise<unknown>) => {
  try { await promise; } catch (error) { return error; }
  assert.fail('expected a failure');
};
/** A link that records what it heard. */
const recording = () => {
  const heard: string[] = [];
  return { heard, link: { down: (detail?: string) => { heard.push(`down ${detail ?? ''}`); }, up: () => { heard.push('up'); } } };
};

test('the store counts the outages that ended, not a link that came back while another is still down', { timeout: 5_000 }, () => {
  const status = new ConnectionStatus(() => 1);
  const stream = status.link('stream');
  const request = status.link('request');
  assert.equal(status.recovered(), 0);
  stream.down('a');
  request.down('b');
  stream.up();
  assert.equal(status.recovered(), 0, 'the request link is still down');
  request.up();
  assert.equal(status.recovered(), 1);
  status.setPending(2);
  assert.equal(status.recovered(), 1, 'a change of the queue is no recovery');
  request.down('c');
  request.dispose();
  assert.equal(status.recovered(), 2, 'the last link down going away ends the outage too');
});

test('a read without an answer reports the link down and is the connection bar\'s; an answer brings it up', { timeout: 10_000 }, async () => {
  const { heard, link } = recording();
  const offline = hostJsonFrom(async () => { throw new TypeError('fetch failed'); }, link);
  const read = await failure(offline('/api/memory'));
  assert.ok(read instanceof HostError);
  assert.equal(read.message, hostText.offline);
  assert.equal(connectionLost(read), true);
  assert.equal(placeError(read), '');
  assert.deepEqual(heard, ['down fetch failed']);

  // Its own time running out is no answer either.
  const silent = hostJsonFrom((_path: string, init: Init) => new Promise<Response>((_resolve, reject) => {
    const signal = AbortSignal.timeout(init.timeoutMs ?? 0);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }), link);
  assert.equal(connectionLost(await failure(silent('/api/memory', { timeoutMs: 20 }))), true);

  for (const status of [502, 503, 504]) {
    const proxy = hostJsonFrom(async () => new Response('Bad Gateway', { status, headers: { 'content-type': 'text/html' } }), link);
    const error = await failure(proxy('/api/settings'));
    assert.equal(connectionLost(error), true, `a proxy's bare ${status}`);
  }
  assert.equal(heard.length, 5);

  const refusing = hostJsonFrom(async () => Response.json({ error: '没有这个项目。' }, { status: 404 }), link);
  const refusal = await failure(refusing('/api/memory'));
  assert.equal(connectionLost(refusal), false, 'the host answered');
  assert.equal(placeError(refusal), '没有这个项目。');
  assert.equal(heard.at(-1), 'up');
});

test('a write without an answer reports the link down, but its unknown outcome stays where it happened', { timeout: 10_000 }, async () => {
  const { heard, link } = recording();
  const offline = hostJsonFrom(async () => { throw new TypeError('fetch failed'); }, link);
  const write = await failure(offline('/api/memory', { method: 'POST', body: {} }));
  assert.ok(write instanceof HostError);
  assert.equal(write.outcome, 'unknown');
  assert.equal(connectionLost(write), false);
  assert.equal(placeError(write), hostText.unknown);
  assert.deepEqual(heard, ['down fetch failed']);
});

test('the caller\'s own abort reports nothing', { timeout: 10_000 }, async () => {
  const { heard, link } = recording();
  const controller = new AbortController();
  controller.abort(new DOMException('closed', 'AbortError'));
  const json = hostJsonFrom(async (_path: string, init: Init) => { throw init.signal?.reason; }, link);
  await failure(json('/api/memory', { signal: controller.signal }));
  assert.deepEqual(heard, []);
});

test('connectionLost: the transport\'s no answer and timeout; never a refusal, an unknown outcome or a plain error', { timeout: 5_000 }, () => {
  assert.equal(connectionLost(new HostUnavailable('x')), true);
  assert.equal(connectionLost(new TimedOut('x')), true);
  for (const error of [new WriteRefused('x'), new CommandOutcomeUnknown('x'), new Error('x'), new HostError('x', { status: 403 }), 'x']) {
    assert.equal(connectionLost(error), false, String(error));
  }
});

/** A workstation on a host that answers the connect, then never answers until the request's signal aborts. */
async function connectedThenSilent() {
  let silent = false;
  const replies: unknown[] = [{ enabled: false, authenticated: true }, { sessions: [], defaultCwd: '/workspace' },
    { harnesses: [{ id: 'pi', state: 'ready' }] }];
  const fetch = (_url: string | URL | Request, init?: RequestInit) => {
    if (!silent) return Promise.resolve(Response.json(replies.shift() ?? {}));
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
    });
  };
  const workstation = new Workstation(origin => new PageTransport(origin, true, fetch as typeof globalThis.fetch), () => {});
  const connected = await workstation.call('connect', { address: 'https://station.test', auth: 'none', password: '' });
  assert.ok(connected.ok);
  silent = true;
  return { workstation, key: (connected.value as Connection).key };
}

test('a read whose time ran out reaches the page as no answer (unavailable), as one without any answer does', { timeout: 10_000 }, async () => {
  const { workstation, key } = await connectedThenSilent();
  const reply = await workstation.call('workspaces', { key }, AbortSignal.timeout(30));
  assert.deepEqual(reply, { ok: false, error: '主机请求超时或已取消。', unavailable: true });
  workstation.close();
});

test('the side panel\'s lists that got no answer say nothing of their own: the failure is the connection bar\'s', { timeout: 10_000 }, async () => {
  const api = new PageTransport('https://station.test', true, (async () => { throw new TypeError('fetch failed'); }) as typeof globalThis.fetch);
  assert.ok(await failure(api.jobs()) instanceof HostUnavailable);
  assert.ok(await failure(api.tasks()) instanceof HostUnavailable);
  // The host's own refusal is still the list's reason.
  const refusing = new PageTransport('https://station.test', true, (async () => Response.json({ error: 'pf 不可用' }, { status: 500 })) as typeof globalThis.fetch);
  assert.deepEqual(await refusing.jobs(), { jobs: null, reason: '无法读取工单列表，请检查连接。' });
  api.close();
  refusing.close();
});
