// carries: apps/client/src/main/native-host-catalogue.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { maxEnvelopeBytes } from '@polyforge/shared';
import { readNativeHostCatalogue } from '../src/main/native-host-catalogue.ts';
import type { Channel } from '../src/main/channel.ts';
import { rootFetchSetup } from '../src/main/root-setup-staging.ts';
import { testChannel } from './fixtures/channel-keys.ts';

const { channel, envelope } = testChannel('dev');
const options = { channel: 'rc', platform: 'linux/amd64', clientVersion: '0.3.0-rc.5' } as const;
type Options = Parameters<typeof readNativeHostCatalogue<'linux/amd64' | 'linux/arm64'>>[1];
const pin = (name: string): Channel => ({ ...channel, name, root: `/channels/${name}` });
const payload = (patch: object = {}) => ({ schema: 1, kind: 'native-host', channel: 'rc', version: '0.3.0-rc.10',
  published: '2026-12-11T08:00:00Z', platform: options.platform, minClient: options.clientVersion, sha256: 'a1'.repeat(32), ...patch });
const response = (bytes: Buffer) => new Response(new Uint8Array(bytes));
const manifest = (name: string, platform = 'linux-amd64') => `${channel.origin}/channels/${name}/bundle/${platform}/manifest.json`;

function fixture(entries: Record<string, () => Response>, selection: Options = options, pinned = pin) {
  const requests: string[] = [];
  return { requests, read: () => readNativeHostCatalogue(async (url, init) => {
    requests.push(url);
    assert.equal(init.redirect, 'error');
    assert.equal(init.cache, 'no-store');
    assert.ok(init.signal);
    assert.ok(Object.hasOwn(entries, url), `unexpected request: ${url}`);
    return entries[url]();
  }, selection, pinned) };
}

const missing = () => new Response('not a manifest', { status: 404 });
const signed = (patch: object = {}) => () => response(envelope(payload(patch)));

test('selects by release order and returns the original signed bytes for ordinary setup', async () => {
  const version = '0.3.0-rc.10';
  const platform = 'linux/arm64';
  const p = payload({ platform, version });
  const raw = envelope(Buffer.from(JSON.stringify(p, null, 2) + '\n'));
  const original = Buffer.concat([Buffer.from('\n '), raw, Buffer.from('\n')]);
  const f = fixture({
    [manifest('rc', 'linux-arm64')]: () => response(original),
    [manifest('release', 'linux-arm64')]: signed({ channel: 'release', platform, version: '0.3.0-rc.9', published: '2026-12-12T08:00:00Z' }),
  }, { ...options, platform });
  const found = await f.read();
  assert.ok(found);
  assert.deepEqual(f.requests, [manifest('rc', 'linux-arm64'), manifest('release', 'linux-arm64')]);
  assert.deepEqual(found.channel, pin('rc'));
  assert.deepEqual(found.selection, { version, platform, minClient: p.minClient });
  assert.equal(found.sha256, p.sha256);
  assert.equal(found.url, `${channel.origin}/channels/rc/bundle/linux-arm64/${version}/polyforge-host-${version}-linux-arm64.tar`);
  assert.deepEqual(found.envelope, original);
  const setup = rootFetchSetup(pin('rc'))(found, { name: 'fixture', uid: '1000', home: '/home/fixture' }, options.clientVersion);
  assert.equal(setup.sha256, found.sha256);
});

test('checks the selected and steadier channels, skips 404, and chooses a newer release', async () => {
  const release = signed({ channel: 'release', version: '0.3.0' });
  for (const rc of [missing, signed()]) {
    const f = fixture({ [manifest('rc')]: rc, [manifest('release')]: release });
    const found = await f.read();
    assert.ok(found);
    assert.deepEqual(f.requests, [manifest('rc'), manifest('release')]);
    assert.equal(found.channel.name, 'release');
    assert.equal(found.selection.version, '0.3.0');
    assert.equal(found.url, `${channel.origin}/channels/release/bundle/linux-amd64/0.3.0/polyforge-host-0.3.0-linux-amd64.tar`);
  }
  const f = fixture({ [manifest('release')]: missing }, { ...options, channel: 'release' });
  assert.equal(await f.read(), null);
  assert.deepEqual(f.requests, [manifest('release')]);
});

test('selects the newest compatible candidate and returns null when none is compatible', async () => {
  const rc = signed({ minClient: '0.3.0-rc.10.dev.2' });
  const release = signed({ channel: 'release', version: '0.3.0-rc.9' });
  const f = fixture({ [manifest('rc')]: rc, [manifest('release')]: release }, { ...options, clientVersion: '0.3.0-rc.10.dev.1' });
  assert.equal((await f.read())?.selection.version, '0.3.0-rc.9');
  assert.equal(await fixture({ [manifest('rc')]: rc, [manifest('release')]: missing }).read(), null);
});

test('identical selections keep the chosen channel; conflicting signed metadata for one version is refused', async () => {
  for (const patch of [{}, { sha256: 'b2'.repeat(32) }, { minClient: '0.3.0' }]) {
    const f = fixture({ [manifest('rc')]: signed(), [manifest('release')]: signed({ channel: 'release', ...patch }) });
    if (Object.keys(patch).length) await assert.rejects(f.read(), /conflict/i);
    else assert.equal((await f.read())?.channel.name, 'rc');
  }
});

test('does not return a valid candidate when another channel has invalid or mismatched signed data', async t => {
  const release = { channel: 'release', version: '0.3.0' };
  const good = envelope(payload(release));
  const { signature } = JSON.parse(good.toString());
  const badSignature = Buffer.from(good.toString().replace(signature, Buffer.alloc(64).toString('base64')));
  const wrongKey = testChannel('dev').envelope(payload(release));
  const { minClient: _, ...withoutMinimum } = payload(release);
  const cases = {
    'bad signature': () => response(badSignature),
    'wrong pinned key': () => response(wrongKey),
    'wrong channel': signed(),
    'legacy kind': signed({ ...release, kind: 'bundle' }),
    'wrong schema': signed({ ...release, schema: 2 }),
    'wrong platform': signed({ ...release, platform: 'linux/arm64' }),
    'dev host version': signed({ ...release, version: '0.3.0-rc.5.dev.1' }),
    'invalid host version': signed({ ...release, version: '0.3.0-rc.05' }),
    'missing minimum': () => response(envelope(withoutMinimum)),
    'invalid minimum': signed({ ...release, minClient: 'v0.3.0' }),
    'invalid published': signed({ ...release, published: '2026-02-30T08:00:00Z' }),
    'invalid digest': signed({ ...release, sha256: 'A1'.repeat(32) }),
    'unexpected field': signed({ ...release, url: 'https://other.invalid/artifact.tar' }),
    'oversize body': () => response(Buffer.alloc(maxEnvelopeBytes + 1)),
  };
  for (const [name, invalid] of Object.entries(cases)) await t.test(name, async () => {
    const read = fixture({ [manifest('rc')]: signed(), [manifest('release')]: invalid }).read;
    if (name === 'bad signature' || name === 'wrong pinned key') await assert.rejects(read, { code: 'signature-invalid' });
    else await assert.rejects(read);
  });
});

test('redirects and other read errors fail closed', async t => {
  const redirected = response(envelope(payload({ channel: 'release' })));
  Object.defineProperty(redirected, 'redirected', { value: true });
  const cases = {
    'fetch rejects redirect': () => { throw new TypeError('fixture redirect rejected'); },
    'unexpected redirect response': () => Response.redirect(`${channel.origin}/elsewhere`, 302),
    'unexpected followed redirect': () => redirected,
    'HTTP unavailable': () => new Response(null, { status: 503 }),
  };
  for (const [name, invalid] of Object.entries(cases)) await t.test(name, async () => {
    await assert.rejects(fixture({ [manifest('rc')]: signed(), [manifest('release')]: invalid }).read());
  });
});

test('reads the Mac local host from the darwin-arm64 series', async () => {
  const platform = 'darwin/arm64';
  const f = fixture({ [manifest('rc', 'darwin-arm64')]: signed({ platform }), [manifest('release', 'darwin-arm64')]: missing },
    { ...options, platform } as unknown as Options);
  const found = await f.read();
  assert.equal(found?.selection.platform, platform);
  assert.equal(found?.url, `${channel.origin}/channels/rc/bundle/darwin-arm64/${found?.selection.version}/polyforge-host-${found?.selection.version}-darwin-arm64.tar`);
});

test('refuses unsupported selections and invalid trusted HTTPS channel scope before requesting', async () => {
  for (const selection of [{ channel: 'dev' }, { platform: 'darwin/amd64' }, { clientVersion: 'v0.3.0' }]) {
    const f = fixture({}, { ...options, ...selection } as Options);
    await assert.rejects(f.read());
    assert.deepEqual(f.requests, []);
  }
  for (const patch of [{ origin: 'http://fixture.invalid' }, { root: '/other' }, { name: 'release' }]) {
    const f = fixture({}, options, name => ({ ...pin(name), ...patch }));
    await assert.rejects(f.read());
    assert.deepEqual(f.requests, []);
  }
});
