// carries: apps/workstation/kiri/prepare-rc-migration.mjs apps/workstation/boot/dev-channel-pin.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createPublicKey, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { prepareRcMigration } from './prepare-rc-migration.mjs';
import { verifyRelease } from '../boot/bootloader.mjs';
import { arch, channelKey, directory, releaseTree, publish, writeFiles } from '../launcher/test/fixtures.mjs';

const timeout = 25_000;
const repo = fileURLToPath(new URL('../../../', import.meta.url));
async function fixture(t) {
  const root = await directory(t, 'rc-migration-');
  const source = join(root, 'old-state'), oldImage = join(root, 'old-image'), newImage = join(root, 'new-image');
  const release = join(root, 'public-bridge'), destination = join(root, 'new-state');
  const pub = channelKey('dev', '/channels/dev', 'test'), dev = channelKey('dev', '/channels/dev', 'devbundle');
  const preview = { ...pub, channel: 'rc', root: '/channels/rc' };
  for (const dir of [source, oldImage, newImage, release]) await mkdir(dir);
  for (const [dir, pin] of [[oldImage, pub], [newImage, preview]]) {
    await writeFile(join(dir, 'channel.json'), JSON.stringify({ channel: pin.channel, root: pin.root, origins: ['https://download.example.invalid'], keyId: pin.keyId, publicKeyPem: pin.publicKeyPem }));
    await writeFile(join(dir, 'base.json'), JSON.stringify({ level: 1, platform: `linux/${arch}` }));
  }
  await writeFile(join(newImage, 'dev-channel.json'), dev.channelJson(['https://download.example.invalid']));
  const tree = await releaseTree('migration');
  async function install(path, signer, version) {
    const bundle = await publish(root, signer, version, tree);
    await writeFiles(path, tree);
    await writeFile(join(path, '.release.json'), JSON.stringify({ schema: 1, envelope: JSON.parse(bundle.envelope) }));
    return bundle;
  }
  const id = randomUUID();
  const oldRelease = join(source, 'components/releases', id);
  await install(oldRelease, pub, '0.3.0-rc.3');
  await writeFile(join(source, 'components/supervisor.lock'), '');
  await writeFile(join(source, 'components/selection.json'), JSON.stringify({ current: { version: '0.3.0-rc.3', id }, previous: null, pending: null }));
  await mkdir(join(source, 'polyforge-data'));
  await writeFile(join(source, 'polyforge-data/keep.txt'), 'operator data stays byte-identical\n');
  await install(release, preview, '0.3.0-rc.3.1');
  const oldBoot = join(root, 'rc3-bootloader.mjs');
  await writeFile(oldBoot, execFileSync('git', ['-C', repo, 'show', 'v0.3.0-rc.3:apps/workstation/boot/bootloader.mjs'], { env: { PATH: process.env.PATH }, maxBuffer: 1024 * 1024 }));
  const oldVerifier = (await import(pathToFileURL(oldBoot).href)).verifyRelease;
  const pin = p => ({ ...p, key: createPublicKey(p.publicKeyPem), level: 1, platform: `linux/${arch}` });
  return { root, source, destination, oldImage, newImage, release, oldRelease, pub, preview, dev, pin, oldVerifier, tree };
}

test('offline migration preserves old rollback state and verifies both generations before activating a copy', { timeout }, async t => {
  const f = await fixture(t);
  const before = await readFile(join(f.source, 'components/selection.json'));
  f.oldVerifier(f.pin(f.pub), f.oldRelease, '0.3.0-rc.3');
  assert.throws(() => f.oldVerifier(f.pin(f.pub), f.release, '0.3.0-rc.3.1'), /release-manifest-invalid/);
  const script = fileURLToPath(new URL('./prepare-rc-migration.mjs', import.meta.url));
  const result = JSON.parse(execFileSync(process.execPath, [script, f.source, f.destination, f.oldImage, f.newImage, f.release],
    { env: { PATH: process.env.PATH }, encoding: 'utf8', timeout: 15_000 }));
  assert.equal(result.status, 'prepared-not-installed');
  assert.deepEqual(await readFile(join(f.source, 'components/selection.json')), before);
  assert.deepEqual(await readFile(join(f.destination, 'polyforge-data/keep.txt')), await readFile(join(f.source, 'polyforge-data/keep.txt')));
  const selected = JSON.parse(await readFile(join(f.destination, 'components/selection.json'), 'utf8'));
  assert.equal(selected.current.version, '0.3.0-rc.3.1');
  assert.equal(selected.previous, null);
  verifyRelease(f.pin(f.preview), join(f.destination, 'components/releases', selected.current.id), selected.current.version);
  f.oldVerifier(f.pin(f.pub), f.oldRelease, '0.3.0-rc.3');
  await assert.rejects(prepareRcMigration(f), /destination must be new/);
  const version = '0.3.0-rc.4.dev.1';
  const delivered = await publish(f.root, f.dev, version, f.tree);
  const devRelease = join(f.root, 'actual-delivered-release');
  await writeFiles(devRelease, f.tree);
  const envelope = JSON.parse(delivered.envelope);
  await writeFile(join(devRelease, '.release.json'), JSON.stringify({ schema: 1, envelope }));
  assert.throws(() => f.oldVerifier(f.pin(f.pub), devRelease, version), /release-signature-invalid/);
  verifyRelease({ ...f.pin(f.preview), dev: f.pin(f.dev) }, devRelease, version);
  f.oldVerifier(f.pin(f.pub), f.oldRelease, '0.3.0-rc.3');
});

test('a running old supervisor or an unfinished transition refuses preparation', { timeout }, async t => {
  const f = await fixture(t);
  const holder = spawn('flock', ['--exclusive', join(f.source, 'components/supervisor.lock'),
    process.execPath, '-e', 'console.log("locked"); process.stdin.resume();'], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => { holder.stdin.end(); });
  await new Promise(resolve => holder.stdout.once('data', resolve));
  await assert.rejects(prepareRcMigration(f), /stop the old host/);
  const exited = new Promise(resolve => holder.once('exit', resolve));
  holder.stdin.end();
  await exited;
  await writeFile(join(f.source, 'components/transition.json'), '{}');
  await assert.rejects(prepareRcMigration(f), /an update is unfinished/);
});

test('interruption before activation leaves the old state usable and refuses legacy public pin', { timeout }, async t => {
  const f = await fixture(t);
  await assert.rejects(prepareRcMigration(f, async () => { throw new Error('simulated interruption before rename'); }), /simulated interruption/);
  assert.ok(!(await readdir(f.root)).includes('new-state'));
  assert.ok(!(await readdir(f.root)).some(n => n.startsWith('.new-state-migration-')));
  f.oldVerifier(f.pin(f.pub), f.oldRelease, '0.3.0-rc.3');
  await writeFile(join(f.newImage, 'channel.json'), await readFile(join(f.oldImage, 'channel.json')));
  await assert.rejects(prepareRcMigration(f), /migration image pins do not match/);
});
