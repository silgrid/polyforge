// carries: apps/station/src/request-ids.ts apps/station/src/station.ts apps/station/src/http.ts
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { Adapter } from '@polyforge/session/service';
import { readConfig } from '@polyforge/settings/service';
import { json } from '../src/http.ts';
import { createRequestIds, maxKeptAnswers, maxKeptBytes } from '../src/request-ids.ts';
import { createStation } from '../src/station.ts';

const password = 'request-ids-fixture';

/** A runtime that records each prompt as a user message and settles. */
const adapter: Adapter = {
  available: async () => true,
  async start(input) {
    return {
      async prompt(text: string) {
        input.onEvent({ type: 'agent_start' });
        input.onEvent({ type: 'message_end', message: { role: 'user', content: text } });
        input.onEvent({ type: 'agent_settled' });
      },
      async abort() { input.onEvent({ type: 'agent_settled', aborted: true }); },
      async answer() { /* no dialogs */ },
      close() { /* nothing to release */ },
    };
  },
};

async function fixture(t: TestContext, selected: Adapter = adapter) {
  const root = await mkdtemp(join(tmpdir(), 'request-ids-test-'));
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: 'http://127.0.0.1',
    PF_STATION_STATE: join(root, 'state'), PF_STATION_WORKSPACE: workspace, PF_STATION_PF: join(root, 'absent-pf') });
  const station = createStation(config, { pi: selected, claude: selected });
  await new Promise<void>(resolve => station.server.listen(0, '127.0.0.1', resolve));
  const address = station.server.address();
  assert.ok(address && typeof address === 'object');
  config.origin.port = String(address.port);
  const origin = config.origin.origin;
  t.after(async () => { await station.close(); await rm(root, { recursive: true, force: true }); });

  const post = (path: string, body: unknown, cookie: string, key?: string) => fetch(origin + path, { method: 'POST',
    headers: { 'content-type': 'application/json', origin, cookie, ...(key && { 'idempotency-key': key }) }, body: JSON.stringify(body) });
  async function login() {
    const response = await post('/api/web-auth', { password }, '');
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie')!.split(';', 1)[0];
  }
  async function session(cookie: string) {
    const response = await post('/api/agent/new', { type: 'ensure_session', harness: 'pi', cwd: workspace }, cookie);
    assert.equal(response.status, 200);
    return ((await response.json()) as { sessionId: string }).sessionId;
  }
  /** The user messages in the session's history, once its turn settled. */
  async function sent(cookie: string, id: string) {
    for (let i = 0; i < 100; i++) {
      const lease = await (await post(`/api/agent/${id}/lease`, {}, cookie)).json() as { running: boolean };
      if (!lease.running) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const response = await fetch(`${origin}/api/sessions/${id}?tail=50`, { headers: { cookie } });
    const { context } = await response.json() as { context: { messages: { role: string; content: unknown }[] } };
    return context.messages.filter(message => message.role === 'user').map(message => typeof message.content === 'string'
      ? message.content : (message.content as { text?: string }[]).map(block => block.text ?? '').join(''));
  }
  return { post, login, session, sent };
}

test('a session command sent again with its Idempotency-Key runs once: the repeat gets the first answer', async t => {
  const f = await fixture(t);
  const cookie = await f.login();
  const id = await f.session(cookie);
  const key = crypto.randomUUID();
  const first = await f.post(`/api/agent/${id}`, { type: 'prompt', message: 'once' }, cookie, key);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('idempotent-replayed'), null);
  const firstBody = await first.json();
  assert.deepEqual(await f.sent(cookie, id), ['once']);
  const again = await f.post(`/api/agent/${id}`, { type: 'prompt', message: 'once' }, cookie, key);
  assert.equal(again.status, 200);
  assert.equal(again.headers.get('idempotent-replayed'), 'true');
  assert.deepEqual(await again.json(), firstBody);
  assert.deepEqual(await f.sent(cookie, id), ['once']);
  // Another key is another request.
  assert.equal((await f.post(`/api/agent/${id}`, { type: 'prompt', message: 'twice' }, cookie, crypto.randomUUID())).status, 200);
  assert.deepEqual(await f.sent(cookie, id), ['once', 'twice']);
});

test('an answer that says nothing ran is not kept: the same key runs again; another login never sees a kept answer', async t => {
  const f = await fixture(t);
  const cookie = await f.login();
  const other = await f.login();
  const id = await f.session(cookie);
  const key = crypto.randomUUID();
  const refused = await f.post(`/api/agent/${id}`, { type: 'prompt', message: '' }, cookie, key);
  assert.equal(refused.status, 400);
  assert.equal(((await refused.json()) as { accepted?: boolean }).accepted, false);
  const ran = await f.post(`/api/agent/${id}`, { type: 'prompt', message: 'after a refusal' }, cookie, key);
  assert.equal(ran.status, 200);
  assert.equal(ran.headers.get('idempotent-replayed'), null);
  assert.deepEqual(await f.sent(cookie, id), ['after a refusal']);
  const foreign = await f.post(`/api/agent/${id}`, { type: 'prompt', message: 'other login' }, other, key);
  assert.equal(foreign.status, 200);
  assert.equal(foreign.headers.get('idempotent-replayed'), null);
  assert.deepEqual(await f.sent(cookie, id), ['after a refusal', 'other login']);
  // A key that is not an identifier is refused before anything runs.
  const bad = await f.post(`/api/agent/${id}`, { type: 'prompt', message: 'bad key' }, cookie, 'not a key!');
  assert.equal(bad.status, 400);
  assert.deepEqual(await f.sent(cookie, id), ['after a refusal', 'other login']);
});

/** A server whose writes go through one request-id table, with handlers the test controls. */
async function table(t: TestContext, limits?: { entries: number; bytes: number }) {
  const ids = createRequestIds(limits);
  let runs = 0;
  let gate: Promise<void> | undefined;
  const server = createServer((req, res) => {
    const key = req.headers['idempotency-key'];
    void ids.run(typeof key === 'string' ? `scope\0${req.url}\0${key}` : undefined, res, async () => {
      runs++;
      await gate;
      const url = new URL(req.url!, 'http://x');
      const size = Number(url.searchParams.get('size') ?? 0);
      if (url.pathname === '/throw') throw Object.assign(new Error('failed'), { answer: true });
      json(res, url.pathname === '/refuse' ? 409 : 200, url.pathname === '/refuse' ? { accepted: false } : { run: runs, pad: 'x'.repeat(size) });
    }, error => ({ status: 500, value: { error: (error as Error).message } })).catch(() => {
      if (!res.headersSent) json(res as ServerResponse, 500, { error: 'failed' });
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const { port } = server.address() as { port: number };
  const send = async (path: string, key?: string) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: key ? { 'idempotency-key': key } : {} });
    return { status: response.status, replayed: response.headers.get('idempotent-replayed') === 'true', body: await response.json() as Record<string, unknown> };
  };
  return { send, runs: () => runs, hold() { const held = Promise.withResolvers<void>(); gate = held.promise; return () => { gate = undefined; held.resolve(); }; } };
}

test('a repeat that arrives while the first still runs waits for it and gets its answer; a failure is kept as well', async t => {
  const f = await table(t);
  const release = f.hold();
  const first = f.send('/ok', 'k1');
  const second = f.send('/ok', 'k1');
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(f.runs(), 1);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual([a.status, a.replayed, a.body.run], [200, false, 1]);
  assert.deepEqual([b.status, b.replayed, b.body.run], [200, true, 1]);
  const failed = await f.send('/throw', 'k2');
  assert.equal(failed.status, 500);
  assert.deepEqual(await f.send('/throw', 'k2'), { ...failed, replayed: true });
  assert.equal(f.runs(), 2);
  // No key: every request runs.
  await f.send('/ok');
  await f.send('/ok');
  assert.equal(f.runs(), 4);
  // A refusal (`accepted: false`) is not kept.
  await f.send('/refuse', 'k3');
  await f.send('/refuse', 'k3');
  assert.equal(f.runs(), 6);
});

test(`the table keeps the newest ${maxKeptAnswers} answers within ${maxKeptBytes / 1024 / 1024} MiB; a bigger answer than 64 KiB is not kept`, async t => {
  assert.equal(maxKeptAnswers, 1000);
  assert.equal(maxKeptBytes, 2 * 1024 * 1024);
  const f = await table(t, { entries: 3, bytes: 4040 });
  for (const key of ['a', 'b', 'c', 'd']) await f.send('/ok', key);
  assert.equal(f.runs(), 4);
  assert.equal((await f.send('/ok', 'a')).replayed, false, 'the oldest went');
  assert.equal((await f.send('/ok', 'd')).replayed, true);
  // Over the byte budget, the oldest go until it fits.
  await f.send('/ok?size=4000', 'big');
  assert.equal((await f.send('/ok?size=4000', 'big')).replayed, true);
  assert.equal((await f.send('/ok', 'd')).replayed, false, 'pushed out by bytes');
  const huge = await table(t);
  await huge.send('/ok?size=70000', 'h');
  assert.equal((await huge.send('/ok?size=70000', 'h')).replayed, false);
});


test('a 502 that may have reached the runtime is kept for its request ID instead of being marked unrun', async t => {
  let delivers = 0;
  const failing: Adapter = {
    available: async () => true,
    async start(input) {
      return {
        async prompt(text) {
          input.onEvent({ type: 'agent_start' });
          input.onEvent({ type: 'message_end', message: { role: 'user', content: text } });
          if (text !== 'hold') input.onEvent({ type: 'agent_settled' });
        },
        async deliver() { delivers++; throw new Error('write may have reached the runtime'); },
        async abort() {}, close() {},
      };
    },
  };
  const f = await fixture(t, failing);
  const cookie = await f.login();
  const id = await f.session(cookie);
  const start = await f.post(`/api/agent/${id}`, { type: 'prompt', message: 'hold' }, cookie);
  assert.equal(start.status, 200);
  const key = crypto.randomUUID();
  const first = await f.post(`/api/agent/${id}`, { type: 'prompt', message: '插话', streamingBehavior: 'steer' }, cookie, key);
  assert.equal(first.status, 502);
  assert.equal(((await first.json()) as { accepted?: boolean }).accepted, undefined);
  const again = await f.post(`/api/agent/${id}`, { type: 'prompt', message: '插话', streamingBehavior: 'steer' }, cookie, key);
  assert.equal(again.status, 502);
  assert.equal(again.headers.get('idempotent-replayed'), 'true');
  assert.equal(delivers, 1);
});
