// carries: v0.3.0/client/src/main/installer-source.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BUNDLE_VERSION_PATH, CHANNEL_PATH, imageInstallerSource, installerSource, readImageFile } from '../src/main/installer-source.ts';

const channel = (origin: string) => Buffer.from(JSON.stringify({ origin, path: '/bundle/dev', publicKeyPem: 'k' }));

/** A `docker image save` archive: manifest.json naming uncompressed layer tars under blobs/sha256/. */
async function imageArchive(layers: Record<string, string>[], options: { gzipLast?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'image-archive-'));
  const image = join(root, 'image');
  await mkdir(join(image, 'blobs', 'sha256'), { recursive: true });
  const names: string[] = [];
  for (const [index, files] of layers.entries()) {
    const tree = join(root, `layer-${index}`);
    for (const [path, content] of Object.entries(files)) {
      await mkdir(join(tree, path, '..'), { recursive: true });
      await writeFile(join(tree, path), content);
    }
    const name = `blobs/sha256/${String(index).padStart(64, '0')}`;
    const gzip = options.gzipLast && index === layers.length - 1;
    execFileSync('tar', [gzip ? '-czf' : '-cf', join(image, name), '-C', tree, '.']);
    names.push(name);
  }
  await writeFile(join(image, 'manifest.json'), JSON.stringify([{ Config: 'blobs/sha256/config', RepoTags: null, Layers: names }]));
  await writeFile(join(image, 'blobs', 'sha256', 'config'), '{}');
  const archive = join(root, 'seed.tar');
  execFileSync('tar', ['-cf', archive, '-C', image, 'blobs', 'manifest.json']);
  return archive;
}

test('channel.json comes from the topmost image layer that has it', async () => {
  const archive = await imageArchive([
    { 'opt/polyforge/bootstrap/channel.json': channel('https://old.example.com').toString(), 'usr/bin/tool': 'x'.repeat(5000) },
    { 'etc/other': 'y' },
    { 'opt/polyforge/bootstrap/channel.json': channel('http://34.84.200.247:30081').toString() },
    { [`opt/${'long-directory-name/'.repeat(8)}file`]: 'z' },
  ]);
  assert.deepEqual(JSON.parse((await readImageFile(archive, CHANNEL_PATH))!.toString()).origin, 'http://34.84.200.247:30081');
  assert.equal(await readImageFile(archive, 'opt/polyforge/bootstrap/missing.json'), undefined);
  assert.equal((await readImageFile(archive, `opt/${'long-directory-name/'.repeat(8)}file`))?.toString(), 'z');
});

test('a compressed top layer or a damaged archive yields no source', async () => {
  const compressed = await imageArchive([{ 'opt/polyforge/bootstrap/channel.json': channel('https://a.example').toString() }], { gzipLast: true });
  assert.equal(await readImageFile(compressed, CHANNEL_PATH), undefined);
  const root = await mkdtemp(join(tmpdir(), 'image-archive-'));
  await writeFile(join(root, 'seed.tar'), 'synthetic Docker save archive\n');
  await assert.rejects(readImageFile(join(root, 'seed.tar'), CHANNEL_PATH));
});

test('the installer URL is the channel origin\'s /install/ bundle of the image version', () => {
  assert.deepEqual(installerSource(channel('http://34.84.200.247:30081'), '0.3.0-dev.19'),
    { url: 'http://34.84.200.247:30081/install/polyforge-host-installer-v0.3.0-dev.19.tar.gz', version: 'v0.3.0-dev.19' });
  assert.deepEqual(installerSource(channel('https://releases.example.com'), '0.3.0'),
    { url: 'https://releases.example.com/install/polyforge-host-installer-v0.3.0.tar.gz', version: 'v0.3.0' });
  for (const [bytes, version] of [
    [undefined, '0.3.0-dev.19'],
    [channel('http://34.84.200.247:30081'), null],
    [channel('http://34.84.200.247:30081'), '0.3.0-rc.1'],
    [channel('http://34.84.200.247:30081'), 'v0.3.0-dev.19'],
    [channel('http://34.84.200.247:30081/bundle'), '0.3.0-dev.19'],
    [channel('ftp://34.84.200.247'), '0.3.0-dev.19'],
    [Buffer.from('{'), '0.3.0-dev.19'],
  ] as const) assert.equal(installerSource(bytes, version), null, `${bytes} ${version}`);
});

const seedDir = 'opt/polyforge/bootstrap/seed';

test('without update-config the installer version is the Bundle version in the image\'s seed', async () => {
  // As a release image: the kiri layer's seed with its version, then the seed replaced by a signed Bundle's (rm + COPY).
  const archive = await imageArchive([
    { [CHANNEL_PATH]: channel('http://34.84.200.247:30081').toString(), [BUNDLE_VERSION_PATH]: '0.3.0-dev.14\n' },
    { 'opt/polyforge/bootstrap/.wh.seed': '' },
    { [BUNDLE_VERSION_PATH]: '0.3.0-dev.20\n', [`${seedDir}/station/src.ts`]: 'x' },
  ]);
  assert.deepEqual(await imageInstallerSource(archive),
    { url: 'http://34.84.200.247:30081/install/polyforge-host-installer-v0.3.0-dev.20.tar.gz', version: 'v0.3.0-dev.20' });
});

test('a file a higher layer removed does not show through from a lower one', async () => {
  const lower = { [CHANNEL_PATH]: channel('https://releases.example.com').toString(), [BUNDLE_VERSION_PATH]: '0.3.0-dev.14\n' };
  for (const removal of [
    { 'opt/polyforge/bootstrap/.wh.seed': '' },
    { [`${seedDir}/.wh.bundle-version`]: '' },
    { [`${seedDir}/.wh..wh..opq`]: '', [`${seedDir}/station/src.ts`]: 'x' },
    { 'opt/polyforge/.wh..wh..opq': '' },
  ] as Record<string, string>[]) {
    const archive = await imageArchive([lower, removal, { 'etc/other': 'y' }]);
    assert.equal(await readImageFile(archive, BUNDLE_VERSION_PATH), undefined, JSON.stringify(removal));
    assert.equal(await imageInstallerSource(archive), null, JSON.stringify(removal));
  }
  // An opaque directory keeps its own layer's entries, and a sibling's whiteout removes only the sibling.
  const kept = await imageArchive([lower, { [`${seedDir}/.wh..wh..opq`]: '', [BUNDLE_VERSION_PATH]: '0.3.0-dev.21' },
    { [`${seedDir}/.wh.bundle-version.old`]: '', 'opt/polyforge/bootstrap/.wh.seeds': '' }]);
  assert.equal((await readImageFile(kept, BUNDLE_VERSION_PATH))?.toString(), '0.3.0-dev.21');
  assert.equal((await imageInstallerSource(kept))?.version, 'v0.3.0-dev.21');
});

test('an image without a channel, a seed version, or a valid one offers no installer', async () => {
  const version = { [BUNDLE_VERSION_PATH]: '0.3.0-dev.20\n' };
  const origin = { [CHANNEL_PATH]: channel('https://releases.example.com').toString() };
  assert.equal(await imageInstallerSource(await imageArchive([version])), null);
  assert.equal(await imageInstallerSource(await imageArchive([origin])), null);
  assert.equal(await imageInstallerSource(await imageArchive([{ ...origin, [BUNDLE_VERSION_PATH]: 'v0.3.0-dev.20' }])), null);
  assert.equal(await imageInstallerSource(await imageArchive([{ ...origin, [BUNDLE_VERSION_PATH]: '0'.repeat(300) }])), null);
});
