// carries: packages/host/src/channel.ts, packages/contract/src/envelope.ts
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { maxEnvelopeBytes, UPDATE_CHANNELS } from '@polyforge/contract';
import { channelOf, fetchEnvelope, openEnvelope, webFetch } from '../src/channel.ts';
import { hostPayload, testChannel } from './fixtures/channel-keys.ts';

test('release and rc are public directories of dl.polyforge.silgrid.ai; the internal dev channel shares the published key', () => {
  for (const name of [...UPDATE_CHANNELS, 'dev'] as const) {
    const channel = channelOf(name);
    assert.equal(channel.name, name);
    assert.equal(channel.origin, 'https://dl.polyforge.silgrid.ai');
    assert.equal(channel.root, `/channels/${name}`);
    assert.equal(channel.home, 'https://polyforge.silgrid.ai');
    // The key id is the name and the first 16 hex of sha256(SPKI DER): it must name the embedded key.
    assert.equal(channel.keyId, 'dev-1a312310322d2bf5');
    const der = Buffer.from(channel.publicKeyPem.replace(/-----[A-Z ]+-----|\s/g, ''), 'base64');
    assert.equal(createHash('sha256').update(der).digest('hex'),
      '1a312310322d2bf588c6a717c8b7bc886c1d48430d920d54c3657b83e47dc1e0');
  }
});

test('an envelope is verified before its payload is read: key, signature, canonical base64, kind and channel', () => {
  const { channel, envelope } = testChannel();
  const good = envelope(hostPayload('0.3.0-dev.27'));
  assert.equal(openEnvelope(good, { kind: 'native-host' }, channel).version, '0.3.0-dev.27');
  assert.equal(openEnvelope(good, { kind: 'native-host', version: '0.3.0-dev.27' }, channel).sha256, 'a'.repeat(64));
  const parsed = JSON.parse(good.toString());
  const other = testChannel();
  const cases: [string, Buffer][] = [
    ['another key', other.envelope(hostPayload('0.3.0-dev.27'))],
    ['the embedded key id under another name', envelope(hostPayload('0.3.0-dev.27'), 'prod')],
    ['a changed payload', Buffer.from(JSON.stringify({ ...parsed, payload: Buffer.from(JSON.stringify(hostPayload('0.3.0-dev.28'))).toString('base64') }))],
    ['a short signature', Buffer.from(JSON.stringify({ ...parsed, signature: Buffer.alloc(63).toString('base64') }))],
    ['non-canonical base64', Buffer.from(JSON.stringify({ ...parsed, payload: `${parsed.payload}\n` }))],
    ['an extra key', Buffer.from(JSON.stringify({ ...parsed, note: 'x' }))],
    ['not JSON', Buffer.from('{')],
    ['too large', Buffer.alloc(64 * 1024 + 1, 32)],
    ['another kind', envelope({ ...hostPayload('0.3.0-dev.27'), kind: 'installer' })],
    ['another channel', envelope({ ...hostPayload('0.3.0-dev.27'), channel: 'dev' })],
    ['a payload without published', envelope({ ...hostPayload('0.3.0-dev.27'), published: undefined })],
    ['a bad version', envelope(hostPayload('v0.3.0-dev.27'))],
    ['a payload that is not an object', envelope(Buffer.from('[1]'))],
  ];
  for (const [what, bytes] of cases) assert.throws(() => openEnvelope(bytes, { kind: 'native-host' }, channel), what);
  assert.throws(() => openEnvelope(good, { kind: 'native-host', version: '0.3.0-dev.26' }, channel));
});

test('fetchEnvelope reads <origin><root>/<path> once, null for a missing file, and throws for anything else', async () => {
  const { channel, envelope } = testChannel();
  const asked: string[] = [];
  const files = new Map([['https://dl.example.test/channels/rc/bundle/linux-amd64/manifest.json', envelope(hostPayload('0.3.0-dev.27'))]]);
  const fetch = async (url: string) => {
    asked.push(url);
    if (url.includes('broken')) return { status: 500, body: Buffer.alloc(0) };
    const body = files.get(url);
    return body ? { status: 200, body } : { status: 404, body: Buffer.from('not found') };
  };
  assert.equal((await fetchEnvelope(fetch, 'bundle/linux-amd64/manifest.json', { kind: 'native-host' }, channel))?.version, '0.3.0-dev.27');
  assert.equal(await fetchEnvelope(fetch, 'bundle/linux-amd64/manifest-0.3.0-dev.1.json', { kind: 'native-host' }, channel), null);
  await assert.rejects(fetchEnvelope(fetch, 'bundle/linux-amd64/broken.json', { kind: 'native-host' }, channel));
  assert.deepEqual(asked, ['https://dl.example.test/channels/rc/bundle/linux-amd64/manifest.json',
    'https://dl.example.test/channels/rc/bundle/linux-amd64/manifest-0.3.0-dev.1.json', 'https://dl.example.test/channels/rc/bundle/linux-amd64/broken.json']);
});

test('webFetch asks without cache or redirects and reads no more than one byte over the envelope limit', async () => {
  const seen: RequestInit[] = [];
  const fetch = webFetch(async (_url, init) => {
    seen.push(init);
    return new Response(Buffer.alloc(maxEnvelopeBytes * 3, 65), { status: 200 });
  });
  const { status, body } = await fetch('https://dl.example.test/x');
  assert.equal(status, 200);
  assert.equal(body.length, maxEnvelopeBytes + 1);
  assert.equal(seen[0].cache, 'no-store');
  assert.equal(seen[0].redirect, 'error');
  assert.ok(seen[0].signal);
  const small = await webFetch(async () => new Response('nope', { status: 404 }))('https://dl.example.test/y');
  assert.deepEqual([small.status, small.body.toString()], [404, 'nope']);
});
