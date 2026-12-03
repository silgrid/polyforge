// carries: v0.3.0/workstation/launcher/{channel,release}.mjs
// The signed Bundle manifest, `check` with the base level gate and the origins override, and installing a release
// from its four component ZIPs (ported from the dev.25 'checks signed raw manifest bytes…' and 'stages a signed product
// tree…' cases). The file re-runs itself in a private network namespace: every case talks to a local HTTP server.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { check, manifest, readChannel } from '../channel.mjs';
import { stage } from '../release.mjs';
import { channelKey, directory, publish, reexecInNamespace, releaseTree, fixturePf } from './fixtures.mjs';

if (!await reexecInNamespace(import.meta.url, test)) suite();

// A channel server: URL's last segment → bytes (`files`), with every request logged; `status(url)` may override.
async function serve(t, files = new Map(), status = () => 0) {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    const code = status(req.url);
    if (code) return res.writeHead(code).end();
    const bytes = files.get(req.url.split('/').pop());
    res.writeHead(bytes ? 200 : 404).end(bytes);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { origin: `http://127.0.0.1:${server.address().port}`, files, requests };
}

async function image(t, signer, origins) {
  const dir = await directory(t);
  await writeFile(join(dir, 'channel.json'), signer.channelJson(origins));
  return { dir, channel: readChannel(dir) };
}

function location(root) {
  const c = join(root, 'components');
  return { root: c, releases: join(c, 'releases'), downloads: join(c, 'downloads') };
}

function suite() {
  test('checks the signed manifest envelope and binds channel, platform and the four components', async t => {
    const work = await directory(t);
    const signer = channelKey();
    const server = await serve(t);
    const { channel } = await image(t, signer, [server.origin]);
    const files = await releaseTree('new', fixturePf('v0.2.5'));
    const good = await publish(work, signer, '0.3.0-dev.3', files);
    server.files.set('manifest.json', good.envelope);
    const info = await manifest(channel);
    assert.deepEqual([info.version, info.requiredBase, info.components.map(item => item.name)], ['0.3.0-dev.3', 1, ['pf', 'station', 'web', 'workflows']]);
    assert.deepEqual(info.envelope, JSON.parse(good.envelope));
    assert.deepEqual(server.requests, [`/channels/test/bundle/${channel.arch}/manifest.json`]);
    // Another key signed it, or the payload was edited after signing.
    server.files.set('manifest.json', (await publish(work, channelKey(), '0.3.0-dev.3', files)).envelope);
    await assert.rejects(manifest(channel), /signature-invalid/);
    const forged = JSON.parse(good.envelope);
    forged.payload = Buffer.from(Buffer.from(forged.payload, 'base64').toString().replace('0.3.0-dev.3', '0.3.0-dev.4')).toString('base64');
    server.files.set('manifest.json', Buffer.from(JSON.stringify(forged)));
    await assert.rejects(manifest(channel), /signature-invalid/);
    for (const mutate of [payload => { payload.platform = 'linux/riscv64'; }, payload => { payload.channel = 'stable'; },
      payload => { payload.components.pop(); }, payload => { payload.components[0].tree = 'x'; }, payload => { payload.requires = { base: 0 }; }]) {
      server.files.set('manifest.json', (await publish(work, signer, '0.3.0-dev.3', files, { mutate })).envelope);
      await assert.rejects(manifest(channel), /manifest-invalid/);
    }
    server.files.delete('manifest.json');
    await assert.rejects(manifest(channel), /channel-unavailable/);
  });

  test('check answers the base level gate (I4: blocked, requiredBase) and tries the release\'s https origins first', async t => {
    const work = await directory(t);
    const signer = channelKey();
    const mirror = await serve(t);
    const server = await serve(t);
    const { dir, channel } = await image(t, signer, [server.origin]);
    const files = await releaseTree('new', fixturePf('v0.2.5'));
    const self = { version: '0.3.0-dev.2', dir: join(work, 'no-release'), baseLevel: 1 };
    server.files.set('manifest.json', (await publish(work, signer, '0.3.0-dev.3', files)).envelope);
    assert.deepEqual(await check(self, { dir }), { current: '0.3.0-dev.2', latest: '0.3.0-dev.3', upgradable: true, blocked: null,
      requiredBase: 1, baseLevel: 1 });
    server.files.set('manifest.json', (await publish(work, signer, '0.3.0-dev.3', files, { mutate: payload => { payload.requires.base = 2; } })).envelope);
    assert.deepEqual(await check(self, { dir }), { current: '0.3.0-dev.2', latest: '0.3.0-dev.3', upgradable: false,
      blocked: 'base-required', requiredBase: 2, baseLevel: 1 });
    assert.equal((await check({ ...self, version: '0.3.0-dev.3' }, { dir })).upgradable, false);
    // The running release's signed payload names an origin: it is asked first. Only https ever overrides (Q2), so the
    // test's http mirror is ignored and the image's origin answers.
    const release = join(work, 'release');
    await mkdir(release);
    const withMirror = await publish(work, signer, '0.3.0-dev.2', files, { origins: ['https://mirror.invalid'] });
    await writeFile(join(release, '.release.json'), `${JSON.stringify({ schema: 1, envelope: JSON.parse(withMirror.envelope) })}\n`);
    server.files.set('manifest.json', (await publish(work, signer, '0.3.0-dev.3', files)).envelope);
    const before = server.requests.length;
    assert.equal((await check({ ...self, dir: release }, { dir })).latest, '0.3.0-dev.3');
    assert.equal(server.requests.length, before + 1);
    assert.deepEqual(mirror.requests, []);
    assert.equal(channel.origins[0], server.origin);
  });

  test('stages a signed release from its component ZIPs and rejects unsafe, corrupted or mismatching ones', async t => {
    const work = await directory(t);
    const root = await directory(t);
    const paths = location(root);
    await mkdir(paths.releases, { recursive: true });
    const signer = channelKey();
    const server = await serve(t);
    const { channel } = await image(t, signer, [server.origin]);
    const files = await releaseTree('new', fixturePf('v0.2.5'));
    const install = async published => {
      for (const [name, bytes] of published.files) server.files.set(name, bytes);
      return stage(paths, channel, await manifest(channel), channel.origins);
    };
    const good = await publish(work, signer, '0.3.0-dev.3', files);
    const installed = await install(good);
    assert.equal(installed.version, '0.3.0-dev.3');
    const dir = join(paths.releases, installed.id);
    assert.equal(await readFile(join(dir, 'bin/pf'), 'utf8'), files['bin/pf'][0]);
    assert.equal((await stat(join(dir, 'bin/pf'))).mode & 0o777, 0o700);
    assert.equal((await stat(join(dir, 'station/src.ts'))).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(await readFile(join(dir, '.release.json'), 'utf8')), { schema: 1, envelope: JSON.parse(good.envelope) });
    assert.deepEqual((await readdir(dir)).sort(), ['.release.json', 'bin', 'station', 'web', 'workflows']);
    // The same signed release again: the installed directory is reused, nothing is downloaded.
    const requests = server.requests.length;
    assert.deepEqual(await install(good), installed);
    assert.equal(server.requests.length, requests + 1);

    for (const [component, entry] of [
      ['station', ['station/../../out', 'outside staging', 0o100644]],
      ['web', ['web/link', '/etc/passwd', 0o120777]],
      ['station', ['station/src.ts', 'duplicate', 0o100644]],
      ['web', ['web\\escape', 'backslash', 0o100644]],
      // A member outside its own component's root.
      ['web', ['station/extra.mjs', 'smuggled', 0o100644]],
      ['pf', ['bin/tailscaled', 'extra binary', 0o100755]],
    ]) {
      await assert.rejects(install(await publish(work, signer, '0.3.0-dev.3', files, { extra: { [component]: [entry] } })),
        /archive-layout-invalid/, entry[0]);
    }
    // Signed trees that do not match the ZIPs.
    await assert.rejects(install(await publish(work, signer, '0.3.0-dev.3', files, { mutate: payload => { payload.components[1].tree = 'c'.repeat(64); } })),
      /release-tree-mismatch/);
    // A pf not downloaded before (an already verified downloads/pf.zip would be reused, as after a restart).
    const bigger = await publish(work, signer, '0.3.0-dev.4', { ...files, 'bin/pf': [fixturePf('v0.2.6'), 0o100755] });
    const pf = bigger.components[0];
    server.files.set('manifest.json', bigger.envelope);
    for (const [name, bytes] of bigger.files) server.files.set(name, bytes);
    server.files.set(pf.sha256, Buffer.concat([bigger.files.get(pf.sha256), Buffer.from('too big')]));
    await assert.rejects(stage(paths, channel, await manifest(channel), channel.origins), /archive-size-mismatch/);
    const corrupted = Buffer.from(bigger.files.get(pf.sha256));
    corrupted[0] ^= 1;
    server.files.set(pf.sha256, corrupted);
    await assert.rejects(stage(paths, channel, await manifest(channel), channel.origins), /archive-digest-mismatch/);
    // A missing blob (404) is final at once (owner ruling: 4xx except 408/429 is not retried).
    server.files.delete(pf.sha256);
    const began = Date.now();
    const asked = server.requests.length;
    await assert.rejects(stage(paths, channel, await manifest(channel), channel.origins), /archive-download-failed/);
    assert.ok(Date.now() - began < 900, String(Date.now() - began));
    assert.equal(server.requests.length - asked, 2);
    assert.deepEqual(await readdir(paths.releases), [installed.id]);
    assert.equal((await readdir(paths.root)).some(name => name.startsWith('.stage-')), false);
    await assert.rejects(stat(join(root, 'out')), { code: 'ENOENT' });
    assert.equal(typeof randomUUID(), 'string');
  });
}
