import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LocalWorkstation, localStartOptions, STOP_GRACE_SECONDS, STOP_TIMEOUT_MS, stopArgs } from '../src/main/local-workstation.ts';
import { runtimeFiles } from '../src/main/kiri-runtime.ts';

test('the Mac host starts the bundled base image with host-image.json and the built-in AIHub on by default', () => {
  const runtime = { dockerPath: '/app/Kiri.app/Contents/Resources/bin/docker', endpoint: 'unix:///Users/me/.kiri/docker.sock' };
  assert.deepEqual(localStartOptions('/app/Resources/kiri', '/Users/me/Library/Application Support/polyforge-client', runtime,
    'secret', { login: 'alice', name: 'Alice' }), {
    base: '/app/Resources/kiri/base/base.json',
    archive: '/app/Resources/kiri/base/base.tar.zst',
    hostImage: '/Users/me/Library/Application Support/polyforge-client/host-image.json',
    dockerPath: runtime.dockerPath, endpoint: runtime.endpoint,
    password: 'secret', owner: { login: 'alice', name: 'Alice' }, aihubDefault: true,
  });
  assert.equal(localStartOptions('/k', '/u', runtime, 'secret', undefined).aihubDefault, true);
});

test('the local host needs start.mjs, the base manifest and archive, and the Kiri runtime', async t => {
  const resources = await mkdtemp(join(tmpdir(), 'pf-local-files-'));
  t.after(() => rm(resources, { recursive: true, force: true }));
  const kiri = join(resources, 'kiri');
  await mkdir(join(kiri, 'base'), { recursive: true });
  const host = new LocalWorkstation(resources, join(resources, 'user-data'), resources, true);
  assert.equal(new LocalWorkstation(resources, join(resources, 'user-data'), resources, false).unavailable(), '本机仅支持 Mac ARM64 安装包。');
  const files = ['start.mjs', 'base/base.json', 'base/base.tar.zst'];
  for (const file of files) {
    assert.equal(host.unavailable(), '此安装包不支持本机。');
    await writeFile(join(kiri, file), '');
  }
  // The dev.25 layout (seed.tar, seed-manifest.json) alone is not enough.
  assert.equal(host.unavailable(), '此安装包不含本地运行环境。');
  for (const file of runtimeFiles) await writeFile(join(kiri, file), '');
  assert.equal(host.unavailable(), null);
  assert.equal(host.imageOutcome, null);
});

test('the local host stops with stage 0\'s grace: docker stop --time 90, and the CLI waits longer than that', () => {
  assert.equal(STOP_GRACE_SECONDS, 90);
  assert.deepEqual(stopArgs('c0ffee'), ['container', 'stop', '--time', '90', 'c0ffee']);
  assert.ok(STOP_TIMEOUT_MS >= 100_000);
});
