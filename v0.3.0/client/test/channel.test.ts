// carries: v0.3.0/client/src/main/channel.ts
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { appRelease, CHANNEL, compareVersions, fetchEnvelope, MAX_ENVELOPE_BYTES, openEnvelope, webFetch } from '../src/main/channel.ts';
import { macPayload, testChannel } from './fixtures/channel-keys.ts';

test('the embedded channel is the dev channel on dl.polyforge.silgrid.ai with the published dev key', () => {
  assert.equal(CHANNEL.name, 'dev');
  assert.equal(CHANNEL.origin, 'https://dl.polyforge.silgrid.ai');
  assert.equal(CHANNEL.root, '/channels/dev');
  assert.equal(CHANNEL.home, 'https://polyforge.silgrid.ai');
  // The key id is the name and the first 16 hex of sha256(SPKI DER): it must name the embedded key.
  assert.equal(CHANNEL.keyId, 'dev-1a312310322d2bf5');
  const der = Buffer.from(CHANNEL.publicKeyPem.replace(/-----[A-Z ]+-----|\s/g, ''), 'base64');
  assert.equal(createHash('sha256').update(der).digest('hex'),
    '1a312310322d2bf588c6a717c8b7bc886c1d48430d920d54c3657b83e47dc1e0');
});

test('the live dev.25 mac envelope verifies with the embedded key', async () => {
  // Byte for byte https://dl.polyforge.silgrid.ai/channels/dev/mac/manifest-0.3.0-dev.25.json (sha256 98966020…).
  const bytes = await readFile(new URL('./fixtures/channel-dev-mac-0.3.0-dev.25.json', import.meta.url));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), '98966020631d8fe7ba524c357024268a9adc9028ec6c9994da169e8ec0a01186');
  const payload = openEnvelope(bytes, { kind: 'mac-app' });
  assert.equal(payload.version, '0.3.0-dev.25');
  assert.equal(payload.sha256, '86a3fb710a6524bce1191810847b8f22c6513383453fcb957d194b9ace1c593e');
});

test('an envelope is verified before its payload is read: key, signature, canonical base64, kind and channel', () => {
  const { channel, envelope } = testChannel();
  const good = envelope(macPayload('0.3.0-dev.27'));
  assert.equal(openEnvelope(good, { kind: 'mac-app' }, channel).version, '0.3.0-dev.27');
  assert.equal(openEnvelope(good, { kind: 'mac-app', version: '0.3.0-dev.27' }, channel).file, 'Polyforge-0.3.0-dev.27-arm64.zip');
  const parsed = JSON.parse(good.toString());
  const other = testChannel();
  const cases: [string, Buffer][] = [
    ['another key', other.envelope(macPayload('0.3.0-dev.27'))],
    ['the embedded key id under another name', envelope(macPayload('0.3.0-dev.27'), 'prod')],
    ['a changed payload', Buffer.from(JSON.stringify({ ...parsed, payload: Buffer.from(JSON.stringify(macPayload('0.3.0-dev.28'))).toString('base64') }))],
    ['a short signature', Buffer.from(JSON.stringify({ ...parsed, signature: Buffer.alloc(63).toString('base64') }))],
    ['non-canonical base64', Buffer.from(JSON.stringify({ ...parsed, payload: `${parsed.payload}\n` }))],
    ['an extra key', Buffer.from(JSON.stringify({ ...parsed, note: 'x' }))],
    ['not JSON', Buffer.from('{')],
    ['too large', Buffer.alloc(64 * 1024 + 1, 32)],
    ['another kind', envelope({ ...macPayload('0.3.0-dev.27'), kind: 'installer' })],
    ['another channel', envelope({ ...macPayload('0.3.0-dev.27'), channel: 'stable' })],
    ['a payload without published', envelope({ ...macPayload('0.3.0-dev.27'), published: undefined })],
    ['a bad version', envelope(macPayload('v0.3.0-dev.27'))],
    ['a payload that is not an object', envelope(Buffer.from('[1]'))],
  ];
  for (const [what, bytes] of cases) assert.throws(() => openEnvelope(bytes, { kind: 'mac-app' }, channel), what);
  assert.throws(() => openEnvelope(good, { kind: 'mac-app', version: '0.3.0-dev.26' }, channel));
});

test('fetchEnvelope reads <origin><root>/<path> once, null for a missing file, and throws for anything else', async () => {
  const { channel, envelope } = testChannel();
  const asked: string[] = [];
  const files = new Map([['https://dl.example.test/channels/dev/mac/manifest.json', envelope(macPayload('0.3.0-dev.27'))]]);
  const fetch = async (url: string) => {
    asked.push(url);
    if (url.includes('broken')) return { status: 500, body: Buffer.alloc(0) };
    const body = files.get(url);
    return body ? { status: 200, body } : { status: 404, body: Buffer.from('not found') };
  };
  assert.equal((await fetchEnvelope(fetch, 'mac/manifest.json', { kind: 'mac-app' }, channel))?.version, '0.3.0-dev.27');
  assert.equal(await fetchEnvelope(fetch, 'mac/manifest-0.3.0-dev.1.json', { kind: 'mac-app' }, channel), null);
  await assert.rejects(fetchEnvelope(fetch, 'mac/broken.json', { kind: 'mac-app' }, channel));
  assert.deepEqual(asked, ['https://dl.example.test/channels/dev/mac/manifest.json',
    'https://dl.example.test/channels/dev/mac/manifest-0.3.0-dev.1.json', 'https://dl.example.test/channels/dev/mac/broken.json']);
});

test('versions compare as numbers, a release after its pre-releases', () => {
  const order = ['0.2.9', '0.3.0-dev.2', '0.3.0-dev.10', '0.3.0-dev.26', '0.3.0-gmi.1', '0.3.0', '0.3.1-dev.1', '0.10.0'];
  for (let i = 0; i < order.length; i++) {
    for (let j = 0; j < order.length; j++) assert.equal(Math.sign(compareVersions(order[i], order[j])), Math.sign(i - j), `${order[i]} ${order[j]}`);
  }
});

test('the app\'s release is the version in its bundled base.json; none without one or for an invalid one', async t => {
  const resources = await mkdtemp(join(tmpdir(), 'pf-app-release-'));
  t.after(() => rm(resources, { recursive: true, force: true }));
  assert.equal(appRelease(resources), undefined);
  await mkdir(join(resources, 'kiri', 'base'), { recursive: true });
  const file = join(resources, 'kiri', 'base', 'base.json');
  await writeFile(file, JSON.stringify({ schema: 1, platform: 'linux/arm64', version: '0.3.0-dev.26', level: 1 }));
  assert.equal(appRelease(resources), '0.3.0-dev.26');
  for (const bad of ['{', JSON.stringify({ version: 'v0.3.0' }), JSON.stringify({ version: 26 }), JSON.stringify([]), 'x'.repeat(70000)]) {
    await writeFile(file, bad);
    assert.equal(appRelease(resources), undefined, bad.slice(0, 40));
  }
});

test('webFetch asks without cache or redirects and reads no more than one byte over the envelope limit', async () => {
  const seen: RequestInit[] = [];
  const fetch = webFetch(async (_url, init) => {
    seen.push(init);
    return new Response(Buffer.alloc(MAX_ENVELOPE_BYTES * 3, 65), { status: 200 });
  });
  const { status, body } = await fetch('https://dl.example.test/x');
  assert.equal(status, 200);
  assert.equal(body.length, MAX_ENVELOPE_BYTES + 1);
  assert.equal(seen[0].cache, 'no-store');
  assert.equal(seen[0].redirect, 'error');
  assert.ok(seen[0].signal);
  const small = await webFetch(async () => new Response('nope', { status: 404 }))('https://dl.example.test/y');
  assert.deepEqual([small.status, small.body.toString()], [404, 'nope']);
});
