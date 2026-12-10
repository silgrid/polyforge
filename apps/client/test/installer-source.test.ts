// carries: apps/client/src/main/installer-source.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installerSource, latestInstallerSource } from '../src/main/installer-source.ts';
import { testChannel } from './fixtures/channel-keys.ts';

const sha = 'c'.repeat(64);
const installerPayload = (version: string, extra: object = {}) => ({
  schema: 2, kind: 'installer', channel: 'rc', version, published: '2026-12-20T03:00:00Z',
  file: `polyforge-host-installer-v${version}.tar.gz`, size: 15000, sha256: sha,
  base: { file: `polyforge-base-${version}-amd64.tar.zst`, size: 1, sha256: 'd'.repeat(64), rawSize: 2, imageId: `sha256:${'e'.repeat(64)}`, level: 1 },
  caddy: { file: 'caddy.tar.zst', size: 1, sha256: 'f'.repeat(64), rawSize: 2, imageId: `sha256:${'0'.repeat(64)}`, source: 'x' },
  ...extra,
});

function serve(files: Record<string, Buffer | number>) {
  const asked: string[] = [];
  const fetch = async (url: string) => {
    asked.push(url);
    const body = files[url];
    if (typeof body === 'number') return { status: body, body: Buffer.alloc(0) };
    return body ? { status: 200, body } : { status: 404, body: Buffer.alloc(0) };
  };
  return { fetch, asked };
}

test('the installer of the app\'s own release comes from the channel\'s signed installer manifest of that version', async () => {
  const { channel, envelope } = testChannel();
  const { fetch, asked } = serve({
    'https://dl.example.test/channels/rc/installer/manifest-0.3.0-dev.26.json': envelope(installerPayload('0.3.0-dev.26')),
  });
  assert.deepEqual(await installerSource(fetch, '0.3.0-dev.26', [channel]), {
    url: 'https://dl.example.test/channels/rc/installer/polyforge-host-installer-v0.3.0-dev.26.tar.gz',
    version: 'v0.3.0-dev.26', sha256: sha, size: 15000,
  });
  assert.deepEqual(asked, ['https://dl.example.test/channels/rc/installer/manifest-0.3.0-dev.26.json']);
});

test('an rc release (0.3.0-rc.1, the beta) has its installer like a dev one', async () => {
  const { channel, envelope } = testChannel();
  const { fetch } = serve({
    'https://dl.example.test/channels/rc/installer/manifest-0.3.0-rc.1.json': envelope(installerPayload('0.3.0-rc.1')),
  });
  assert.deepEqual(await installerSource(fetch, '0.3.0-rc.1', [channel]), {
    url: 'https://dl.example.test/channels/rc/installer/polyforge-host-installer-v0.3.0-rc.1.tar.gz',
    version: 'v0.3.0-rc.1', sha256: sha, size: 15000,
  });
});

test('no installer without a release, for a version the installer cannot take, or a manifest that is missing', async () => {
  const { channel, envelope } = testChannel();
  const { fetch, asked } = serve({});
  assert.equal(await installerSource(fetch, undefined, [channel]), null);
  assert.equal(await installerSource(fetch, '0.3.0-beta.1', [channel]), null);
  assert.equal(await installerSource(fetch, '0.3.0-dev.26', [channel]), null);
  assert.deepEqual(asked, ['https://dl.example.test/channels/rc/installer/manifest-0.3.0-dev.26.json']);
  void envelope;
});

test('a release published on a steadier channel than the chosen one: its installer is found there', async () => {
  const { channel, envelope } = testChannel();
  const dev = { ...channel, name: 'dev', root: '/channels/dev' };
  const { fetch, asked } = serve({
    'https://dl.example.test/channels/rc/installer/manifest-0.3.0-rc.4.json': envelope(installerPayload('0.3.0-rc.4')),
  });
  assert.equal((await installerSource(fetch, '0.3.0-rc.4', [dev, channel]))?.url,
    'https://dl.example.test/channels/rc/installer/polyforge-host-installer-v0.3.0-rc.4.tar.gz');
  assert.deepEqual(asked, ['https://dl.example.test/channels/dev/installer/manifest-0.3.0-rc.4.json',
    'https://dl.example.test/channels/rc/installer/manifest-0.3.0-rc.4.json']);
});

test('a manifest that does not verify, names another version, file or a bad sha256 or size is refused', async () => {
  const { channel, envelope } = testChannel();
  const other = testChannel();
  const url = 'https://dl.example.test/channels/rc/installer/manifest-0.3.0-dev.26.json';
  for (const [what, body] of [
    ['another key', other.envelope(installerPayload('0.3.0-dev.26'))],
    ['another version', envelope(installerPayload('0.3.0-dev.25'))],
    ['another kind', envelope(installerPayload('0.3.0-dev.26', { kind: 'mac-app' }))],
    ['a file outside the series', envelope(installerPayload('0.3.0-dev.26', { file: '../polyforge-host-installer-v0.3.0-dev.26.tar.gz' }))],
    ['another file name', envelope(installerPayload('0.3.0-dev.26', { file: 'polyforge-host-installer-v0.3.0-dev.25.tar.gz' }))],
    ['a short sha256', envelope(installerPayload('0.3.0-dev.26', { sha256: 'c'.repeat(63) }))],
    ['a size of 0', envelope(installerPayload('0.3.0-dev.26', { size: 0 }))],
    ['a huge size', envelope(installerPayload('0.3.0-dev.26', { size: 2 ** 40 }))],
  ] as const) {
    await assert.rejects(installerSource(serve({ [url]: body }).fetch, '0.3.0-dev.26', [channel]), Error, what);
  }
  await assert.rejects(installerSource(serve({ [url]: 503 }).fetch, '0.3.0-dev.26', [channel]));
});

test('the image upgrade takes the channel\'s newest installer (installer/manifest.json), verified the same way', async () => {
  const { channel, envelope } = testChannel();
  const other = testChannel();
  const url = 'https://dl.example.test/channels/rc/installer/manifest.json';
  const { fetch, asked } = serve({ [url]: envelope(installerPayload('0.3.0-dev.30')) });
  assert.deepEqual(await latestInstallerSource(fetch, channel), {
    url: 'https://dl.example.test/channels/rc/installer/polyforge-host-installer-v0.3.0-dev.30.tar.gz',
    version: 'v0.3.0-dev.30', sha256: sha, size: 15000,
  });
  assert.deepEqual(asked, [url]);
  assert.equal(await latestInstallerSource(serve({}).fetch, channel), null);
  for (const body of [other.envelope(installerPayload('0.3.0-dev.30')), envelope(installerPayload('0.3.0-dev.30', { sha256: 'x' })),
    envelope(installerPayload('0.3.0-dev.30', { file: 'polyforge-host-installer-v0.3.0-dev.29.tar.gz' }))]) {
    await assert.rejects(latestInstallerSource(serve({ [url]: body }).fetch, channel));
  }
  await assert.rejects(latestInstallerSource(serve({ [url]: 503 }).fetch, channel));
});
