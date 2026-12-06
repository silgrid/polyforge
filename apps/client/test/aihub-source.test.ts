// carries: apps/client/src/main/aihub-source.ts
// The shared AIHub's channel source (polyforge#302): aihub/<arch>/manifest.json, signed with the channel key, naming
// the image archive and the deploy package the server downloads and checks.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { aihubSource } from '../src/main/aihub-source.ts';
import { testChannel } from './fixtures/channel-keys.ts';

const payload = (version: string, arch = 'amd64', extra: object = {}) => ({
  schema: 2, kind: 'aihub', channel: 'dev', version, published: '2026-12-06T12:00:00Z', platform: `linux/${arch}`,
  imageId: `sha256:${'a'.repeat(64)}`, manifestDigest: `sha256:${'b'.repeat(64)}`, aihub: { sha256: 'c'.repeat(64) },
  file: `polyforge-aihub-${version}-${arch}.tar.zst`, size: 60_000_000, sha256: 'd'.repeat(64),
  deploy: { file: `polyforge-aihub-deploy-${version}.tar.gz`, size: 90_000, sha256: 'e'.repeat(64) },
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

const pointer = (arch: string) => `https://dl.example.test/channels/dev/aihub/${arch}/manifest.json`;

test('the newest shared AIHub of the server\'s arch comes from the channel\'s signed aihub pointer', { timeout: 5000 }, async () => {
  const { channel, envelope } = testChannel();
  const { fetch, asked } = serve({ [pointer('arm64')]: envelope(payload('0.3.0-beta.1', 'arm64')) });
  assert.deepEqual(await aihubSource(fetch, 'arm64', channel), {
    version: '0.3.0-beta.1', arch: 'arm64', imageId: `sha256:${'a'.repeat(64)}`, manifestDigest: `sha256:${'b'.repeat(64)}`,
    archive: { url: 'https://dl.example.test/channels/dev/aihub/arm64/polyforge-aihub-0.3.0-beta.1-arm64.tar.zst',
      file: 'polyforge-aihub-0.3.0-beta.1-arm64.tar.zst', sha256: 'd'.repeat(64), size: 60_000_000 },
    deploy: { url: 'https://dl.example.test/channels/dev/aihub/arm64/polyforge-aihub-deploy-0.3.0-beta.1.tar.gz',
      file: 'polyforge-aihub-deploy-0.3.0-beta.1.tar.gz', sha256: 'e'.repeat(64), size: 90_000 },
  });
  assert.deepEqual(asked, [pointer('arm64')]);
});

test('null when the channel has no aihub series yet (a channel before beta.1)', { timeout: 5000 }, async () => {
  const { channel } = testChannel();
  assert.equal(await aihubSource(serve({}).fetch, 'amd64', channel), null);
});

test('a pointer that does not verify or does not describe that arch\'s AIHub is refused', { timeout: 5000 }, async () => {
  const { channel, envelope } = testChannel();
  const other = testChannel();
  for (const [what, body] of [
    ['another key', other.envelope(payload('0.3.0-beta.1'))],
    ['another kind', envelope(payload('0.3.0-beta.1', 'amd64', { kind: 'base' }))],
    ['another platform', envelope(payload('0.3.0-beta.1', 'amd64', { platform: 'linux/arm64' }))],
    ['another archive name', envelope(payload('0.3.0-beta.1', 'amd64', { file: 'polyforge-aihub-0.3.0-beta.0-amd64.tar.zst' }))],
    ['a path in the archive name', envelope(payload('0.3.0-beta.1', 'amd64', { file: '../polyforge-aihub-0.3.0-beta.1-amd64.tar.zst' }))],
    ['a short sha256', envelope(payload('0.3.0-beta.1', 'amd64', { sha256: 'd'.repeat(63) }))],
    ['an archive of 0 bytes', envelope(payload('0.3.0-beta.1', 'amd64', { size: 0 }))],
    ['a huge archive', envelope(payload('0.3.0-beta.1', 'amd64', { size: 2 ** 40 }))],
    ['no deploy package', envelope(payload('0.3.0-beta.1', 'amd64', { deploy: undefined }))],
    ['another deploy package name', envelope(payload('0.3.0-beta.1', 'amd64', { deploy: { file: 'deploy.tar.gz', size: 1, sha256: 'e'.repeat(64) } }))],
    ['a huge deploy package', envelope(payload('0.3.0-beta.1', 'amd64', { deploy: { file: 'polyforge-aihub-deploy-0.3.0-beta.1.tar.gz', size: 2 ** 30, sha256: 'e'.repeat(64) } }))],
    ['a bad image id', envelope(payload('0.3.0-beta.1', 'amd64', { imageId: 'a'.repeat(64) }))],
    ['a bad manifest digest', envelope(payload('0.3.0-beta.1', 'amd64', { manifestDigest: 'sha256:x' }))],
    ['a version the deploy cannot take', envelope(payload('0.3.0-beta.1', 'amd64', { version: 'latest', file: 'polyforge-aihub-latest-amd64.tar.zst' }))],
  ] as const) {
    await assert.rejects(aihubSource(serve({ [pointer('amd64')]: body }).fetch, 'amd64', channel), Error, what);
  }
  await assert.rejects(aihubSource(serve({ [pointer('amd64')]: 503 }).fetch, 'amd64', channel));
});
