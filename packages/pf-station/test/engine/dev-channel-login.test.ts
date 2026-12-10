import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HubTransport } from '@polyforge/pf-core/aihub';
import { verifyPinnedLogin } from '../../src/engine/dev-channel-login.ts';

const pin = 'https://official.example.invalid:443';
const connected = () => ({ baseURL: pin, apiKey: 'synthetic-key' });
const identity = Buffer.from(JSON.stringify({ id: 'usr_fixture', display_name: 'Fixture', user_type: 'human', role: 'writer' }));
const timeout = 5_000;

test('pinned login uses the effective connection and only the read-only identity exchange', { timeout }, async () => {
  const hub = connected();
  let sent = 0;
  const transport: HubTransport = { async send(req) {
    sent++;
    assert.deepEqual([req.scheme, req.hostname, req.port, req.method, req.requestURI, req.body],
      ['https', 'official.example.invalid', '443', 'GET', '/api/v1/me', null]);
    assert.ok(req.headers.includes('Bearer synthetic-key'));
    return { status: 200, headers: {}, body: identity };
  } };
  assert.equal(await verifyPinnedLogin(pin, () => hub, new AbortController().signal, transport), true);
  assert.equal(sent, 1);
});

test('a connection configured without the default port is the pinned server', { timeout }, async () => {
  let sent = 0;
  const transport: HubTransport = { async send() { sent++; return { status: 200, headers: {}, body: identity }; } };
  const hub = { ...connected(), baseURL: 'https://official.example.invalid' };
  assert.equal(await verifyPinnedLogin(pin, () => hub, new AbortController().signal, transport), true);
  assert.equal(sent, 1);
});

test('no effective matching connection, no configured login or a canceled check sends nothing', { timeout }, async () => {
  const transport: HubTransport = { async send() { assert.fail('unexpected exchange'); } };
  for (const hub of [undefined, { ...connected(), baseURL: 'https://another.example.invalid:443' },
    { ...connected(), baseURL: 'http://official.example.invalid:443' }, { ...connected(), baseURL: `${pin}/other` },
    { ...connected(), apiKey: '' }]) {
    assert.equal(await verifyPinnedLogin(pin, () => hub, new AbortController().signal, transport), false);
  }
  assert.equal(await verifyPinnedLogin(pin, connected, AbortSignal.abort(), transport), false);
});

test('ordinary redirect, refusal, malformed answer and connection failure are unsuccessful', { timeout }, async () => {
  const hub = connected();
  for (const [status, body] of [[302, Buffer.alloc(0)], [401, identity], [503, identity],
    [200, Buffer.from('{}')], [200, Buffer.from('not json')]] as const) {
    let sent = 0;
    assert.equal(await verifyPinnedLogin(pin, () => hub, new AbortController().signal, { async send() {
      sent++;
      const headers: Record<string, string[]> = status === 302 ? { location: [`${pin}/login`] } : {};
      return { status, body, headers };
    } }), false);
    assert.equal(sent, 1);
  }
  assert.equal(await verifyPinnedLogin(pin, () => hub, new AbortController().signal, { async send() { throw new Error('offline'); } }), false);
});

test('a replacement, key change or cancellation before the answer discards the result', { timeout }, async () => {
  for (const change of ['connection', 'key', 'cancel'] as const) {
    let hub = connected();
    const stop = new AbortController();
    assert.equal(await verifyPinnedLogin(pin, () => hub, stop.signal, { async send() {
      if (change === 'connection') hub = connected();
      if (change === 'key') hub.apiKey = 'synthetic-new-key';
      if (change === 'cancel') stop.abort();
      return { status: 200, headers: {}, body: identity };
    } }), false);
  }
});
