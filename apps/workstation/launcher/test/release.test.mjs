// carries: apps/workstation/launcher/{channel,release}.mjs
// The signed Bundle manifest, `check` with the base level gate and the origins override, and installing a release
// from its five component ZIPs (ported from the dev.25 'checks signed raw manifest bytes…' and 'stages a signed product
// tree…' cases). The file re-runs itself in a private network namespace: every case talks to a local HTTP server.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { check, manifest, readChannels } from '../channel.mjs';
import { stage } from '../release.mjs';
import { releaseTrees } from '../tree.mjs';
import { channelKey, directory, publish, reexecInNamespace, releaseTree, fixturePf } from './fixtures.mjs';
import { proxyVariables, startProxy } from './proxy.mjs';

if (!await reexecInNamespace(import.meta.url, test)) suite();

// A channel server: URL's last segment → bytes (`files`), with every request logged; `status(url)` may override
// ('hang': the answer never comes).
async function serve(t, files = new Map(), status = () => 0) {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    const code = status(req.url);
    if (code === 'hang') return;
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
  return { dir, channel: readChannels(dir)[0] };
}

function location(root) {
  const c = join(root, 'components');
  return { root: c, releases: join(c, 'releases'), downloads: join(c, 'downloads') };
}

function suite() {
  test('checks the signed manifest envelope and binds channel, platform and the five components', async t => {
    const work = await directory(t);
    const signer = channelKey();
    const server = await serve(t);
    const { channel } = await image(t, signer, [server.origin]);
    const files = await releaseTree('new', fixturePf('v0.2.5'));
    const good = await publish(work, signer, '0.3.0-dev.3', files);
    server.files.set('manifest.json', good.envelope);
    const info = await manifest(channel);
    assert.deepEqual([info.version, info.requiredBase, info.components.map(item => item.name)], ['0.3.0-dev.3', 5, ['pf', 'runtime', 'station', 'web', 'workflows']]);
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
    // No Bundle on the channel (404 from every origin) is told apart from a channel out of reach.
    server.files.delete('manifest.json');
    await assert.rejects(manifest(channel), /manifest-missing/);
  });

  test('check answers the base level gate (I4: blocked, requiredBase) and tries the release\'s https origins first', async t => {
    const work = await directory(t);
    const signer = channelKey();
    const mirror = await serve(t);
    const server = await serve(t);
    const { dir, channel } = await image(t, signer, [server.origin]);
    const files = await releaseTree('new', fixturePf('v0.2.5'));
    const self = { version: '0.3.0-dev.2', dir: join(work, 'no-release'), baseLevel: 5 };
    server.files.set('manifest.json', (await publish(work, signer, '0.3.0-dev.3', files)).envelope);
    assert.deepEqual(await check(self, { dir }), { current: '0.3.0-dev.2', latest: '0.3.0-dev.3', upgradable: true, blocked: null,
      requiredBase: 5, baseLevel: 5, channel: 'test' });
    server.files.set('manifest.json', (await publish(work, signer, '0.3.0-dev.3', files, { mutate: payload => { payload.requires.base = 6; } })).envelope);
    assert.deepEqual(await check(self, { dir }), { current: '0.3.0-dev.2', latest: '0.3.0-dev.3', upgradable: false,
      blocked: 'base-required', requiredBase: 6, baseLevel: 5, channel: 'test' });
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
    assert.deepEqual((await readdir(dir)).sort(), ['.release.json', 'bin', 'runtime', 'station', 'web', 'workflows']);
    assert.equal((await stat(join(dir, 'runtime/bin/node'))).mode & 0o777, 0o700);
    // The same signed release again: the installed directory is reused, nothing is downloaded.
    const requests = server.requests.length;
    assert.deepEqual(await install(good), installed);
    assert.equal(server.requests.length, requests + 1);

    // The unsafe ZIPs go to a volume with nothing installed: there every component is downloaded and extracted (a
    // component whose signed tree an installed release already has is linked instead, see the A4 case below).
    const fresh = location(await directory(t));
    await mkdir(fresh.releases, { recursive: true });
    const installFresh = async published => {
      for (const [name, bytes] of published.files) server.files.set(name, bytes);
      return stage(fresh, channel, await manifest(channel), channel.origins);
    };
    for (const [component, entry] of [
      ['station', ['station/../../out', 'outside staging', 0o100644]],
      ['web', ['web/link', '/etc/passwd', 0o120777]],
      ['station', ['station/src.ts', 'duplicate', 0o100644]],
      ['web', ['web\\escape', 'backslash', 0o100644]],
      // A member outside its own component's root.
      ['web', ['station/extra.mjs', 'smuggled', 0o100644]],
      ['pf', ['bin/tailscaled', 'extra binary', 0o100755]],
      ['runtime', ['station/node', 'a Node outside runtime/', 0o100755]],
    ]) {
      await assert.rejects(installFresh(await publish(work, signer, '0.3.0-dev.3', files, { extra: { [component]: [entry] } })),
        /archive-layout-invalid/, entry[0]);
    }
    assert.deepEqual(await readdir(fresh.releases), []);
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

  test('stages with nothing on PATH: no python3, unzip or any other program extracts or checks the ZIPs', async t => {
    const work = await directory(t);
    const paths = location(await directory(t));
    await mkdir(paths.releases, { recursive: true });
    const signer = channelKey();
    const server = await serve(t);
    const { channel } = await image(t, signer, [server.origin]);
    const files = await releaseTree('new', fixturePf('v0.2.5'));
    const published = await publish(work, signer, '0.3.0-dev.3', files);
    for (const [name, bytes] of published.files) server.files.set(name, bytes);
    const info = await manifest(channel);
    const saved = process.env.PATH;
    process.env.PATH = await directory(t);
    let installed;
    try { installed = await stage(paths, channel, info, channel.origins); } finally { process.env.PATH = saved; }
    assert.equal(await readFile(join(paths.releases, installed.id, 'bin/pf'), 'utf8'), files['bin/pf'][0]);
  });

  // The ZIPs of the five components are fetched only for components whose signed tree no installed release has; the
  // others are hard-linked from the installed release directory (an unchanged Node is on the volume once).
  test('A4: a component whose signed tree is installed is linked, not downloaded; a changed one is downloaded', async t => {
    const work = await directory(t);
    const paths = location(await directory(t));
    await mkdir(paths.releases, { recursive: true });
    const signer = channelKey();
    const server = await serve(t);
    const { channel } = await image(t, signer, [server.origin]);
    const blobs = () => server.requests.filter(url => url.includes('/blobs/sha256/')).map(url => url.split('/').pop());
    const install = async published => {
      for (const [name, bytes] of published.files) server.files.set(name, bytes);
      return stage(paths, channel, await manifest(channel), channel.origins, { exclude: new Set() });
    };
    const files = await releaseTree('new', fixturePf('v0.2.5'));
    const first = await install(await publish(work, signer, '0.3.0-dev.3', files));
    assert.equal(blobs().length, 5);

    // The same five trees in a newer release: no ZIP is downloaded (count 0); the links carry §I2.4's permissions and
    // share the installed files' inodes.
    let seen = blobs().length;
    const same = await publish(work, signer, '0.3.0-dev.4', files);
    const copied = await install(same);
    assert.deepEqual(blobs().slice(seen), []);
    assert.notEqual(copied.id, first.id);
    const dir = join(paths.releases, copied.id);
    assert.deepEqual(JSON.parse(await readFile(join(dir, '.release.json'), 'utf8')), { schema: 1, envelope: JSON.parse(same.envelope) });
    assert.deepEqual(await releaseTrees(dir, { withRelease: true }), Object.fromEntries(same.components.map(item => [item.name, item.tree])));
    assert.equal((await stat(join(dir, 'bin/pf'))).mode & 0o777, 0o700);
    assert.equal((await stat(join(dir, 'station/src.ts'))).mode & 0o777, 0o600);
    assert.equal((await stat(join(dir, 'station/launcher'))).mode & 0o777, 0o700);
    for (const file of ['runtime/bin/node', 'web/index.html']) {
      assert.equal((await stat(join(dir, file))).ino, (await stat(join(paths.releases, first.id, file))).ino, file);
    }
    await assert.rejects(stat(paths.downloads), { code: 'ENOENT' });

    // Only pf changes: only pf's ZIP is downloaded.
    seen = blobs().length;
    const changed = await publish(work, signer, '0.3.0-dev.5', { ...files, 'bin/pf': [fixturePf('v0.2.6'), 0o100755] });
    await install(changed);
    assert.deepEqual(blobs().slice(seen), [changed.components[0].sha256]);

    // An installed copy that no longer matches its signed tree is no source: web/ is edited in every release, so web
    // is downloaded again (the edit reached every release through the shared inode); pf (v0.2.5, still intact in the
    // first two releases), runtime, station and workflows are linked.
    for (const id of await readdir(paths.releases)) await appendFile(join(paths.releases, id, 'web/index.html'), 'edited');
    seen = blobs().length;
    const again = await publish(work, signer, '0.3.0-dev.6', files);
    const repaired = await install(again);
    assert.deepEqual(blobs().slice(seen), [again.components.find(item => item.name === 'web').sha256]);
    assert.deepEqual(await releaseTrees(join(paths.releases, repaired.id), { withRelease: true }),
      Object.fromEntries(again.components.map(item => [item.name, item.tree])));
    assert.equal((await readdir(paths.root)).some(name => name.startsWith('.stage-')), false);
  });

  test('A4: killed while downloading or while copying, the next attempt converges and still copies', { timeout: 120_000 }, async t => {
    const work = await directory(t);
    const root = await directory(t);
    const paths = location(root);
    await mkdir(paths.releases, { recursive: true });
    const signer = channelKey();
    let hang = '';
    const server = await serve(t, new Map(), url => url.endsWith(`/${hang}`) ? 'hang' : 0);
    const { dir: imageDir, channel } = await image(t, signer, [server.origin]);
    const blobs = () => server.requests.filter(url => url.includes('/blobs/sha256/')).map(url => url.split('/').pop());
    // A station with many files, so that copying it takes a while.
    const many = Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`station/many/${i % 30}/${i}.txt`, [`file ${i}\n`.repeat(40), 0o100644]]));
    const files = { ...await releaseTree('new', fixturePf('v0.2.5')), ...many };
    const publishAll = published => { for (const [name, bytes] of published.files) server.files.set(name, bytes); };
    const older = await publish(work, signer, '0.3.0-dev.3', files);
    publishAll(older);
    await stage(paths, channel, await manifest(channel), channel.origins);
    const seen = blobs().length;
    const newer = await publish(work, signer, '0.3.0-dev.4', { ...files, 'bin/pf': [fixturePf('v0.2.6'), 0o100755] });
    publishAll(newer);
    const pf = newer.components[0].sha256;
    const child = () => {
      const code = `const [release, channelModule, root, imageDir] = process.argv.slice(1);
const { stage } = await import(release);
const { manifest, readChannels } = await import(channelModule);
const [channel] = readChannels(imageDir);
const c = root + '/components';
await stage({ root: c, releases: c + '/releases', downloads: c + '/downloads' }, channel, await manifest(channel), channel.origins);`;
      const proc = spawn(process.execPath, ['--input-type=module', '-e', code, new URL('../release.mjs', import.meta.url).href,
        new URL('../channel.mjs', import.meta.url).href, root, imageDir], { env: { PATH: process.env.PATH }, stdio: 'ignore' });
      return { proc, exited: new Promise(resolve => proc.once('exit', (code, signal) => resolve(signal ?? code))) };
    };
    // 1. Killed while pf's ZIP is being downloaded (its answer never comes).
    hang = pf;
    const first = child();
    for (let i = 0; i < 2000 && !blobs().includes(pf); i++) await delay(5);
    first.proc.kill('SIGKILL');
    assert.equal(await first.exited, 'SIGKILL');
    assert.deepEqual(blobs().slice(seen), [pf], 'only pf was asked for');
    // 2. Killed once the staging tree exists (while copying station, unless the copy already finished).
    hang = '';
    const second = child();
    let staging = false;
    for (let i = 0; i < 4000 && !staging; i++) {
      staging = (await readdir(root + '/components')).some(name => name.startsWith('.stage-'));
      if (!staging) await delay(2);
    }
    second.proc.kill('SIGKILL');
    t.diagnostic(`second attempt: ${await second.exited} (staging tree seen: ${staging})`);
    // 3. The next attempt converges: the newer release is installed, and no component but pf was ever downloaded.
    const installed = await stage(paths, channel, await manifest(channel), channel.origins);
    assert.equal(installed.version, '0.3.0-dev.4');
    assert.deepEqual(await releaseTrees(join(paths.releases, installed.id), { withRelease: true }),
      Object.fromEntries(newer.components.map(item => [item.name, item.tree])));
    assert.ok(blobs().slice(seen).every(sha => sha === pf), JSON.stringify(blobs().slice(seen)));
    assert.equal((await readdir(paths.releases)).length, 2);
  });

  // b5: check (and upgrade, which runs manifest and stage) read the proxy variables of the process, like segfetch.
  // channel.invalid resolves only in the proxy, so reaching it means going through the proxy.
  test('b5: a channel only the proxy reaches: check and stage go through HTTP_PROXY; NO_PROXY connects directly', async t => {
    const saved = Object.fromEntries(proxyVariables.map(name => [name, process.env[name]]));
    t.after(() => { for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value; });
    const work = await directory(t);
    const paths = location(await directory(t));
    await mkdir(paths.releases, { recursive: true });
    const signer = channelKey();
    const server = await serve(t);
    const proxy = await startProxy(t, { hosts: { 'channel.invalid': '127.0.0.1' } });
    const { dir, channel } = await image(t, signer, [server.origin.replace('127.0.0.1', 'channel.invalid')]);
    const published = await publish(work, signer, '0.3.0-dev.3', await releaseTree('new', fixturePf('v0.2.5')));
    for (const [name, bytes] of published.files) server.files.set(name, bytes);
    const self = { version: '0.3.0-dev.2', dir: join(work, 'no-release'), baseLevel: 5 };
    await assert.rejects(check(self, { dir }), /channel-unavailable/);
    assert.deepEqual(server.requests, [], 'without the variables the channel is out of reach');
    process.env.HTTP_PROXY = proxy.url;
    assert.equal((await check(self, { dir })).latest, '0.3.0-dev.3');
    const installed = await stage(paths, channel, await manifest(channel), channel.origins);
    assert.equal(installed.version, '0.3.0-dev.3');
    assert.deepEqual(proxy.log.map(entry => `${entry.method} ${entry.target.split('/').pop()}`),
      ['GET manifest.json', 'GET manifest.json', ...published.components.map(item => `GET ${item.sha256}`)]);
    assert.equal(server.requests.length, 7);
    // NO_PROXY names the origin: asked directly (the proxy variable points at a closed port).
    process.env.HTTP_PROXY = 'http://127.0.0.1:1';
    process.env.NO_PROXY = '127.0.0.1';
    const direct = await image(t, signer, [server.origin]);
    assert.equal((await check(self, { dir: direct.dir })).latest, '0.3.0-dev.3');
    assert.equal(proxy.log.length, 7);
    // A proxy URL Node cannot parse: channel-unavailable, the code alone.
    delete process.env.NO_PROXY;
    process.env.HTTP_PROXY = 'http://user:s3cret@[bad';
    await assert.rejects(check(self, { dir: direct.dir }), error => error.message === 'channel-unavailable');
  });
}
