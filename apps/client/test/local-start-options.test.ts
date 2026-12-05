import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HostBase } from '../src/main/host-base.ts';
import { LocalWorkstation, localStartOptions, STOP_GRACE_SECONDS, STOP_TIMEOUT_MS, stopArgs } from '../src/main/local-workstation.ts';
import { runtimeFiles } from '../src/main/kiri-runtime.ts';

const noChannel = (dir: string) => new HostBase({ dir: join(dir, 'host-base'), envelopeFetch: async () => { throw new Error('offline'); },
  rangeFetch: async () => { throw new Error('offline'); } });

test('the Mac host starts the base it downloaded (userData/host-base) with host-image.json and the built-in AIHub on by default', () => {
  const runtime = { dockerPath: '/app/Kiri.app/Contents/Resources/bin/docker', endpoint: 'unix:///Users/me/.kiri/docker.sock' };
  const data = '/Users/me/Library/Application Support/polyforge-client';
  const files = { base: `${data}/host-base/base.json`, archive: `${data}/host-base/${'a'.repeat(64)}.tar.zst` };
  assert.deepEqual(localStartOptions(files, data, runtime, 'secret', { login: 'alice', name: 'Alice' }), {
    base: `${data}/host-base/base.json`,
    archive: `${data}/host-base/${'a'.repeat(64)}.tar.zst`,
    hostImage: '/Users/me/Library/Application Support/polyforge-client/host-image.json',
    dockerPath: runtime.dockerPath, endpoint: runtime.endpoint,
    password: 'secret', owner: { login: 'alice', name: 'Alice' }, aihubDefault: true,
  });
  assert.equal(localStartOptions(files, '/u', runtime, 'secret', undefined).aihubDefault, true);
});

test('the local host needs start.mjs, release.json and the Kiri runtime; no host image (it comes from the channel)', async t => {
  const resources = await mkdtemp(join(tmpdir(), 'pf-local-files-'));
  t.after(() => rm(resources, { recursive: true, force: true }));
  const kiri = join(resources, 'kiri');
  await mkdir(kiri, { recursive: true });
  const userData = join(resources, 'user-data');
  const host = new LocalWorkstation(resources, userData, resources, true, noChannel(userData));
  assert.equal(new LocalWorkstation(resources, userData, resources, false, noChannel(userData)).unavailable(), '本机仅支持 Mac ARM64 安装包。');
  // A dev.30 package's bundled image alone (kiri/base/) is not this package's layout.
  await mkdir(join(kiri, 'base'));
  await writeFile(join(kiri, 'base', 'base.json'), '');
  await writeFile(join(kiri, 'base', 'base.tar.zst'), '');
  for (const file of ['start.mjs', 'release.json']) {
    assert.equal(host.unavailable(), '此安装包不支持本机。');
    await writeFile(join(kiri, file), '');
  }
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
