// carries: apps/workstation/boot/bootloader.mjs apps/workstation/launcher/channel.mjs apps/workstation/launcher/supervise.mjs apps/workstation/service/dev-channel-eligibility.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readChannel, readDevChannel } from '../channel.mjs';
import { bootloader } from './fixtures.mjs';
import { hubRun } from './hub-run.mjs';

const rc = '0.3.0-rc.3';
const preview = '0.3.0-rc.4';
const candidate = '0.3.0-rc.4.dev.1';
const cli = (...args) => ({ do: 'cli', args });
const mode = login => ({ do: 'write', path: 'fixture.json', value: JSON.stringify({ devLogin: login }) });
const counts = { do: 'download-counts' };
const start = { do: 'start' }, stop = { do: 'stop' };
const timeout = 120_000;

test('official login selects separately signed development Bundle; only explicit upgrade switches', { timeout }, async t => {
  const run = await hubRun(t, { stage0File: bootloader, initialVersion: rc, nextVersion: preview, devVersion: candidate,
    plan: [{ do: 'start' }, cli('check'), mode('other'), cli('check'), mode('denied'), cli('check'), counts,
      mode('official'), cli('check'), { do: 'boot-state' }, counts, mode('denied'), cli('upgrade', candidate), counts,
      mode('official'), cli('upgrade', candidate), { do: 'boot-state' }, cli('upgrade', rc), mode('denied'), cli('check'),
      stop, start, { do: 'boot-state' }, cli('upgrade', preview), { do: 'public-manifest' }, stop] });
  const [absent, other, denied, publicOnly, eligible, before, offered, expired, stillNoBlobs, accepted, committed, older,
    afterLoss, stopped, restarted, promoted, publicManifest] = run.out;
  for (const check of [absent, other, denied]) assert.deepEqual([check.stdout?.latest, check.stdout?.channel], [preview, undefined], run.diagnostics);
  assert.deepEqual([eligible.stdout?.latest, eligible.stdout?.channel, eligible.stdout?.upgradable], [candidate, 'dev', true], run.diagnostics);
  assert.equal(publicOnly.dev, 0);
  assert.equal(before.value.running.version, rc);
  assert.deepEqual([offered.dev, offered.blobs], [1, 0]);
  assert.equal(expired.stdout?.reason, 'channel-version-changed');
  assert.equal(stillNoBlobs.blobs, 0);
  assert.deepEqual(accepted.stdout, { status: 'upgraded', version: candidate }, run.diagnostics);
  assert.equal(committed.value.running.version, candidate);
  const oldBoot = join(run.root, 'original-rc3.mjs');
  await writeFile(oldBoot, execFileSync('git', ['-C', fileURLToPath(new URL('../../../../', import.meta.url)),
    'show', 'v0.3.0-rc.3:apps/workstation/boot/bootloader.mjs'], { env: { PATH: process.env.PATH } }));
  const oldVerifier = (await import(pathToFileURL(oldBoot).href)).verifyRelease;
  const publicImage = readChannel(join(run.root, 'bootstrap'));
  assert.throws(() => oldVerifier({ ...publicImage, channel: 'dev', root: '/channels/dev', level: 1,
    platform: `linux/${publicImage.arch}` }, join(run.state, 'components/releases', committed.value.running.id), candidate),
    /release-signature-invalid/);
  assert.equal(older.stdout?.reason, 'version-not-newer');
  assert.deepEqual([afterLoss.stdout?.latest, afterLoss.stdout?.channel], [preview, undefined]);
  assert.equal(stopped.exit, 0);
  assert.equal(restarted.value.running.version, candidate, 'an installed dev Bundle remains bootable without login');
  assert.deepEqual(promoted.stdout, { status: 'upgraded', version: preview });
  assert.ok(run.devRequests.some(path => path.includes('/blobs/sha256/')), 'explicit upgrade downloaded separate artifacts');
  assert.ok(run.publicRequests.every(path => path.startsWith('/channels/rc/')));
  assert.equal(publicManifest.version, preview);
  assert.match(publicManifest.keyId, /^test-/);
  assert.equal(run.out.at(-1).exit, 0);
  assert.ok(run.delivery.transcript.every(line => line.trim().length > 0));
  t.diagnostic(JSON.stringify({ delivery: 'dev-bundle-local.sh init/stage/promote',
    version: candidate, artifacts: run.delivery.artifacts, installed: committed.value.running.version,
    afterRestart: restarted.value.running.version, promoted: promoted.stdout.version,
    oldPublic: publicManifest.version }));
  const bootstrap = join(run.root, 'bootstrap');
  const pinPath = join(bootstrap, 'dev-channel.json');
  const pin = JSON.parse(await readFile(pinPath, 'utf8'));
  assert.match(pin.keyId, /^devbundle-[a-f0-9]{16}$/);
  assert.equal(JSON.parse(run.delivery.indexBytes).key, pin.keyId);
  for (const arch of ['amd64', 'arm64']) {
    const envelope = JSON.parse(await readFile(join(run.delivery.output, 'bundle', arch, 'manifest.json'), 'utf8'));
    assert.equal(envelope.key, pin.keyId);
    assert.equal(JSON.parse(Buffer.from(envelope.payload, 'base64')).version, candidate);
  }
  const publicPin = readChannel(bootstrap);
  assert.equal(readDevChannel(bootstrap, publicPin)?.keyId, pin.keyId);
  for (const keyId of [pin.keyId.replace('devbundle-', 'dev-'), pin.keyId.replace('devbundle-', 'other-'),
    `${pin.keyId.slice(0, -1)}${pin.keyId.endsWith('0') ? '1' : '0'}`]) {
    await writeFile(pinPath, JSON.stringify({ ...pin, keyId }));
    assert.equal(readDevChannel(bootstrap, publicPin), undefined, keyId);
  }
  const publicConfig = JSON.parse(await readFile(join(bootstrap, 'channel.json'), 'utf8'));
  await writeFile(pinPath, JSON.stringify({ ...pin, publicKeyPem: publicConfig.publicKeyPem,
    keyId: publicConfig.keyId.replace('test-', 'devbundle-') }));
  assert.equal(readDevChannel(bootstrap, publicPin), undefined, 'public key cannot also be the development key');
  await writeFile(pinPath, JSON.stringify(pin));
});

test('the development download needs the pinned signing key', { timeout }, async t => {
  const run = await hubRun(t, { stage0File: bootloader, initialVersion: rc, nextVersion: preview, devVersion: candidate,
    wrongDevSignature: true, plan: [start, mode('official'), cli('check'), cli('upgrade', candidate), counts, stop] });
  const [check, upgrade, downloads] = run.out;
  assert.equal(check.code, 1, run.diagnostics);
  assert.deepEqual(check.stderr, ['signature-invalid']);
  assert.equal(upgrade.stdout?.reason, 'signature-invalid');
  assert.equal(downloads.blobs, 0);
  assert.equal(run.selection.current.version, rc);
});

test('without a development image pin, even a verified connection only checks public', { timeout }, async t => {
  const run = await hubRun(t, { stage0File: bootloader, initialVersion: rc, nextVersion: preview, devVersion: candidate,
    omitDevPin: true, plan: [start, mode('official'), cli('check'), counts, stop] });
  assert.deepEqual([run.out[0].stdout?.latest, run.out[0].stdout?.channel], [preview, undefined], run.diagnostics);
  assert.equal(run.out[1].dev, 0);
});
