// carries: apps/client/src/main/channel.ts, packages/shared/src/envelope.ts
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { maxEnvelopeBytes } from '@polyforge/shared';
import { appRelease, CHANNEL_FILE, channelChoices, channelOf, channelsFrom, EDITION_FILE, effectiveChannel, fetchEnvelope, openEnvelope, readAppEdition,
  readChannelChoice, saveChannelChoice, webFetch } from '../src/main/channel.ts';
import { DEFAULT_UPDATE_CHANNEL, UPDATE_CHANNELS } from '../src/shared/client-app-bridge.ts';
import { macPayload, testChannel } from './fixtures/channel-keys.ts';

test('release, rc and dev are directories of dl.polyforge.silgrid.ai, all signed with the published dev key; rc by default', () => {
  assert.deepEqual(UPDATE_CHANNELS, ['release', 'rc', 'dev']);
  assert.equal(DEFAULT_UPDATE_CHANNEL, 'rc');
  for (const name of UPDATE_CHANNELS) {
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

test('a saved dev channel is read only in a 开发版 app, else rc; release and rc always as saved', () => {
  assert.deepEqual(UPDATE_CHANNELS.map(name => [effectiveChannel(name, true), effectiveChannel(name, false)]),
    [['release', 'release'], ['rc', 'rc'], ['dev', 'rc']]);
  assert.deepEqual(channelChoices(true), ['release', 'rc', 'dev']);
  assert.deepEqual(channelChoices(false), ['release', 'rc']);
});

test('a check reads the chosen channel and every steadier one', () => {
  assert.deepEqual(UPDATE_CHANNELS.map(channelsFrom), [['release'], ['rc', 'release'], ['dev', 'rc', 'release']]);
});

test('the package decides 开发版 once, on its first start: userData keeps it over a later package', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-app-edition-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pack = async (name: string, release: object | undefined) => {
    const resources = join(root, name);
    await mkdir(join(resources, 'kiri'), { recursive: true });
    if (release) await writeFile(join(resources, 'kiri', 'release.json'), JSON.stringify(release));
    return resources;
  };
  const dev = await pack('dev', { version: '0.3.0-rc.4.dev.5', minBaseLevel: 4, dev: true });
  const rc = await pack('rc', { version: '0.3.0-rc.4', minBaseLevel: 4, dev: false });
  const none = await pack('none', undefined);
  const userData = join(root, 'user');
  await mkdir(userData);
  const file = join(userData, EDITION_FILE);
  const written = async () => {
    for (let i = 0; i < 100; i++) { try { return await readFile(file, 'utf8'); } catch { await new Promise(resolve => setTimeout(resolve, 10)); } }
    throw new Error('app-edition.json was not written');
  };
  assert.equal(readAppEdition(userData, dev), true);
  assert.equal(await written(), '{"schema":1,"dev":true}\n');
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  // Updated to a steadier channel's package: still a 开发版 app.
  assert.equal(readAppEdition(userData, rc), true);
  await rm(file);
  assert.equal(readAppEdition(userData, rc), false);
  assert.equal(await written(), '{"schema":1,"dev":false}\n');
  assert.equal(readAppEdition(userData, dev), false);
  // A damaged file is no decision; a package without release.json (no local host) is not 开发版.
  await writeFile(file, '{"schema":1,"dev":"yes"}');
  assert.equal(readAppEdition(userData, none), false);
});

test('the channel choice is saved in userData (mode 0600); none, a damaged or another file reads as rc', async t => {
  const userData = await mkdtemp(join(tmpdir(), 'pf-channel-choice-'));
  t.after(() => rm(userData, { recursive: true, force: true }));
  assert.equal(readChannelChoice(userData), 'rc');
  for (const name of UPDATE_CHANNELS) {
    await saveChannelChoice(userData, name);
    assert.equal(readChannelChoice(userData), name);
  }
  const file = join(userData, CHANNEL_FILE);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal(await readFile(file, 'utf8'), '{"schema":1,"channel":"dev"}\n');
  for (const bad of ['{', JSON.stringify({ schema: 1, channel: 'stable' }), JSON.stringify({ schema: 2, channel: 'dev' }),
    JSON.stringify({ schema: 1, channel: 'dev', extra: 1 }), JSON.stringify(null), 'x'.repeat(2000)]) {
    await writeFile(file, bad);
    assert.equal(readChannelChoice(userData), 'rc', bad.slice(0, 40));
  }
});

test('first boot uses the signed package default and a saved channel takes precedence', async t => {
  const userData = await mkdtemp(join(tmpdir(), 'pf-channel-default-'));
  t.after(() => rm(userData, { recursive: true, force: true }));
  const resources = join(userData, 'Resources');
  await mkdir(join(resources, 'kiri'), { recursive: true });
  const metadata = join(resources, 'kiri', 'release.json');
  for (const defaultChannel of UPDATE_CHANNELS) {
    const dev = defaultChannel === 'dev';
    await writeFile(metadata, JSON.stringify({ defaultChannel, dev }));
    assert.equal(effectiveChannel(readChannelChoice(userData, resources), dev), defaultChannel);
  }
  await saveChannelChoice(userData, 'rc');
  assert.equal(effectiveChannel(readChannelChoice(userData, resources), true), 'rc');
  await saveChannelChoice(userData, 'release');
  assert.equal(effectiveChannel(readChannelChoice(userData, resources), true), 'release');
  await writeFile(join(userData, CHANNEL_FILE), '{');
  assert.equal(effectiveChannel(readChannelChoice(userData, resources), true), 'dev');
  await writeFile(metadata, JSON.stringify({ defaultChannel: 'dev', dev: false }));
  assert.equal(readChannelChoice(userData, resources), 'rc');
});

test('the live dev.25 mac envelope of the dev channel verifies with the embedded key', async () => {
  // Byte for byte https://dl.polyforge.silgrid.ai/channels/dev/mac/manifest-0.3.0-dev.25.json (sha256 98966020…).
  const bytes = await readFile(new URL('./fixtures/channel-dev-mac-0.3.0-dev.25.json', import.meta.url));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), '98966020631d8fe7ba524c357024268a9adc9028ec6c9994da169e8ec0a01186');
  const payload = openEnvelope(bytes, { kind: 'mac-app' }, channelOf('dev'));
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

test('the app\'s release is the version in its Resources/kiri/release.json; none without one or for an invalid one', async t => {
  const resources = await mkdtemp(join(tmpdir(), 'pf-app-release-'));
  t.after(() => rm(resources, { recursive: true, force: true }));
  assert.equal(appRelease(resources), undefined);
  // The app carries no host image since MACSPLIT (dev.31): a base.json of an older package layout is no release.
  await mkdir(join(resources, 'kiri', 'base'), { recursive: true });
  await writeFile(join(resources, 'kiri', 'base', 'base.json'), JSON.stringify({ schema: 1, platform: 'linux/arm64', version: '0.3.0-dev.30', level: 1 }));
  assert.equal(appRelease(resources), undefined);
  const file = join(resources, 'kiri', 'release.json');
  await writeFile(file, JSON.stringify({ version: '0.3.0-dev.31', minBaseLevel: 1 }));
  assert.equal(appRelease(resources), '0.3.0-dev.31');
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
