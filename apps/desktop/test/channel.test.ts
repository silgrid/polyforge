// carries: apps/desktop/src/main/channel.ts, packages/contract/src/envelope.ts
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { channelsFrom, DEFAULT_UPDATE_CHANNEL, isDevVersion, isUpdateChannel, maxEnvelopeBytes, UPDATE_CHANNELS } from '@polyforge/contract';
import { appRelease, CHANNEL_FILE, channelChoices, channelOf, effectiveChannel, fetchEnvelope, openEnvelope, readChannelChoice,
  saveChannelChoice, selectedChannel, webFetch } from '../src/main/channel.ts';
import { UPDATE_CHANNEL_LABELS } from '../src/shared/client-app-bridge.ts';
import { macPayload, testChannel } from './fixtures/channel-keys.ts';

test('release and rc are public directories of dl.polyforge.silgrid.ai; the internal dev channel shares the published key', () => {
  assert.deepEqual(UPDATE_CHANNELS, ['release', 'rc']);
  assert.equal(DEFAULT_UPDATE_CHANNEL, 'rc');
  assert.equal(isUpdateChannel('dev'), false);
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

test('a saved channel is read as saved; no choice reads the default', () => {
  assert.deepEqual(UPDATE_CHANNELS.map(name => effectiveChannel(name)), ['release', 'rc']);
  assert.equal(effectiveChannel(undefined), DEFAULT_UPDATE_CHANNEL);
});

test('a development app is fixed to the dev channel and its single choice; channel apps keep release and rc', () => {
  assert.deepEqual(channelChoices(true), ['dev']);
  assert.deepEqual(channelChoices(false), ['release', 'rc']);
  assert.equal(selectedChannel(true, 'release'), 'dev');
  assert.equal(selectedChannel(true, undefined), 'dev');
  assert.equal(selectedChannel(false, 'release'), 'release');
  assert.equal(selectedChannel(false, undefined), 'rc');
  assert.deepEqual(UPDATE_CHANNEL_LABELS, { release: '正式版', rc: '预览版', dev: '开发' });
});

test('a check reads the chosen channel and every steadier one; the dev channel stands alone', () => {
  assert.deepEqual(UPDATE_CHANNELS.map(channelsFrom), [['release'], ['rc', 'release']]);
  assert.deepEqual(channelsFrom('dev'), ['dev']);
});

test('the channel choice is saved in userData (mode 0600); none, a damaged or another file is no choice', async t => {
  const userData = await mkdtemp(join(tmpdir(), 'pf-channel-choice-'));
  t.after(() => rm(userData, { recursive: true, force: true }));
  assert.equal(readChannelChoice(userData), undefined);
  for (const name of UPDATE_CHANNELS) {
    await saveChannelChoice(userData, name);
    assert.equal(readChannelChoice(userData), name);
  }
  const file = join(userData, CHANNEL_FILE);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal(await readFile(file, 'utf8'), '{"schema":1,"channel":"rc"}\n');
  for (const bad of ['{', JSON.stringify({ schema: 1, channel: 'stable' }), JSON.stringify({ schema: 1, channel: 'dev' }),
    JSON.stringify({ schema: 2, channel: 'rc' }), JSON.stringify({ schema: 1, channel: 'rc', extra: 1 }), JSON.stringify(null), 'x'.repeat(2000)]) {
    await writeFile(file, bad);
    assert.equal(readChannelChoice(userData), undefined, bad.slice(0, 40));
  }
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
    ['another channel', envelope({ ...macPayload('0.3.0-dev.27'), channel: 'dev' })],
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
  const files = new Map([['https://dl.example.test/channels/rc/mac/manifest.json', envelope(macPayload('0.3.0-dev.27'))]]);
  const fetch = async (url: string) => {
    asked.push(url);
    if (url.includes('broken')) return { status: 500, body: Buffer.alloc(0) };
    const body = files.get(url);
    return body ? { status: 200, body } : { status: 404, body: Buffer.from('not found') };
  };
  assert.equal((await fetchEnvelope(fetch, 'mac/manifest.json', { kind: 'mac-app' }, channel))?.version, '0.3.0-dev.27');
  assert.equal(await fetchEnvelope(fetch, 'mac/manifest-0.3.0-dev.1.json', { kind: 'mac-app' }, channel), null);
  await assert.rejects(fetchEnvelope(fetch, 'mac/broken.json', { kind: 'mac-app' }, channel));
  assert.deepEqual(asked, ['https://dl.example.test/channels/rc/mac/manifest.json',
    'https://dl.example.test/channels/rc/mac/manifest-0.3.0-dev.1.json', 'https://dl.example.test/channels/rc/mac/broken.json']);
});

test('the app\'s release is the version in its Resources/release.json; none without one or for an invalid one', async t => {
  const resources = await mkdtemp(join(tmpdir(), 'pf-app-release-'));
  t.after(() => rm(resources, { recursive: true, force: true }));
  assert.equal(appRelease(resources), undefined);
  const file = join(resources, 'release.json');
  await writeFile(file, JSON.stringify({ version: '0.3.0-rc.5' }));
  assert.equal(appRelease(resources), '0.3.0-rc.5');
  await writeFile(file, JSON.stringify({ version: '0.3.0-dev.20261217.1' }));
  assert.equal(appRelease(resources), '0.3.0-dev.20261217.1');
  assert.equal(isDevVersion(appRelease(resources)!), true);
  for (const bad of ['{', JSON.stringify({ version: 'v0.3.0' }), JSON.stringify({ version: 26 }), JSON.stringify([]), 'x'.repeat(70000)]) {
    await writeFile(file, bad);
    assert.equal(appRelease(resources), undefined, bad.slice(0, 40));
  }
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
