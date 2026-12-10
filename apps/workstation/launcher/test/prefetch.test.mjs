// carries: apps/workstation/launcher/{prefetch,channel}.mjs
// The host's own update check over its channels (the chosen one and every steadier one, the newest in the release
// order, the base gate), and the background download: installed beside the running release, named in staged.json,
// replaced by a newer one, handed to the upgrade without a second download or channel read, retried after a failure
// without a page. The file re-runs itself in a private network namespace: every case talks to a local HTTP server.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { channelKey, fixturePf, publish, reexecInNamespace, releaseTree } from './fixtures.mjs';

if (!await reexecInNamespace(import.meta.url, test)) await suite();

// A channel server by path: /channels/<channel>/bundle/<arch>/manifest.json per channel, blobs by their sha256 on any
// channel. `down` answers 503 to everything.
async function serve(t) {
  const manifests = new Map();
  const blobs = new Map();
  const requests = [];
  // `hold`: a promise blob requests wait for (a download that is still going on).
  const ch = { manifests, blobs, requests, down: false, hold: undefined };
  const server = createServer(async (req, res) => {
    requests.push(req.url);
    if (ch.down) return res.writeHead(503).end();
    if (ch.hold && req.url.includes('/blobs/')) await ch.hold;
    const channel = /^\/channels\/([a-z]+)\//.exec(req.url)?.[1];
    const bytes = req.url.endsWith('/manifest.json') ? manifests.get(channel) : blobs.get(req.url.split('/').pop());
    if (!bytes) return res.writeHead(404).end();
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    if (!range) return res.writeHead(200, { 'content-length': bytes.length }).end(bytes);
    const start = Number(range[1]);
    const end = range[2] ? Math.min(Number(range[2]), bytes.length - 1) : bytes.length - 1;
    res.writeHead(206, { 'content-range': `bytes ${start}-${end}/${bytes.length}`, 'content-length': end - start + 1 }).end(bytes.subarray(start, end + 1));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  ch.origin = `http://127.0.0.1:${server.address().port}`;
  return ch;
}

async function suite() {
  // The modules read the image directory and <c> from the environment when they load.
  const root = mkdtempSync(join(tmpdir(), 'pf-prefetch-'));
  process.once('exit', () => rmSync(root, { recursive: true, force: true }));
  const bootstrap = join(root, 'bootstrap');
  const c = join(root, 'components');
  await mkdir(bootstrap, { recursive: true });
  await mkdir(join(c, 'releases'), { recursive: true });
  process.env.PF_LAUNCHER_TEST_BOOTSTRAP = bootstrap;
  process.env.PF_BOOT_STATE_DIR = c;
  process.env.PF_LAUNCHER_TEST_UPDATE_RETRY_MS = '300';
  const { checkAnswer, latest } = await import('../channel.mjs');
  const { readStaged, stageCommand, updateWatch } = await import('../prefetch.mjs');
  const location = { root: c, releases: join(c, 'releases'), downloads: join(c, 'downloads'), selection: join(c, 'selection.json'),
    transition: join(c, 'transition.json') };
  const signer = channelKey();
  const work = join(root, 'work');
  await mkdir(work);
  const files = await releaseTree('new', fixturePf('v0.2.5'));
  const self = { version: '0.3.0-rc.4.dev.2', id: randomUUID(), dir: join(root, 'running'), baseLevel: 5 };
  await writeFile(location.selection, JSON.stringify({ current: { version: self.version, id: self.id }, previous: null, pending: null }));

  /** Publishes `version` on `channel` of `ch` (its blobs too); returns the published release. */
  async function put(ch, channel, version, mutate) {
    const published = await publish(work, signer, version, files, { mutate: payload => { payload.channel = channel; mutate?.(payload); } });
    ch.manifests.set(channel, published.envelope);
    for (const [name, bytes] of published.files) if (name !== 'manifest.json') ch.blobs.set(name, bytes);
    return published;
  }
  async function useImage(ch, info) {
    await writeFile(join(bootstrap, 'channel.json'), JSON.stringify({ channel: 'rc', origins: [ch.origin], root: '/channels/rc',
      keyId: signer.keyId, publicKeyPem: signer.publicKeyPem }));
    if (info) await writeFile(join(c, 'host-info.json'), JSON.stringify({ schema: 1, ...info }));
  }
  const releaseDirs = async () => (await readdir(location.releases)).sort();

  test('a 开发版 host reads 开发版, 预览版 and 正式版 and takes the newest in the release order; a non-dev rc host only rc and release', async t => {
    const ch = await serve(t);
    await useImage(ch, { dev: true, channel: 'dev' });
    await put(ch, 'dev', '0.3.0-rc.4.dev.3');
    await put(ch, 'rc', '0.3.0-rc.4');
    await put(ch, 'release', '0.2.4');
    // X.dev.N comes before X: the steadier rc published after the dev builds is the newest.
    let found = await latest(self);
    assert.deepEqual([found.channel.channel, found.info.version], ['rc', '0.3.0-rc.4']);
    assert.deepEqual(checkAnswer(self, found), { current: self.version, latest: '0.3.0-rc.4', upgradable: true, blocked: null, requiredBase: 5,
      baseLevel: 5, channel: 'rc' });
    await put(ch, 'dev', '0.3.0-rc.5.dev.1');
    assert.equal((await latest(self)).channel.channel, 'dev');
    await useImage(ch, { dev: false, channel: 'rc' });
    ch.requests.length = 0;
    assert.equal((await latest(self)).info.version, '0.3.0-rc.4');
    assert.ok(ch.requests.every(url => !url.startsWith('/channels/dev/')), ch.requests.join());
    // A channel with no Bundle yet is passed over; one out of reach fails the whole check (no half answer).
    ch.manifests.delete('release');
    assert.equal((await latest(self)).info.version, '0.3.0-rc.4');
    ch.manifests.delete('rc');
    await assert.rejects(latest(self), /channel-unavailable/);
    await put(ch, 'rc', '0.3.0-rc.4');
    ch.down = true;
    await assert.rejects(latest(self), /channel-unavailable/);
  });

  test('a newest release that needs a newer image is no target: blocked, nothing downloaded', async t => {
    const ch = await serve(t);
    await useImage(ch, { dev: true, channel: 'dev' });
    await put(ch, 'dev', '0.3.0-rc.5.dev.1', payload => { payload.requires.base = 6; });
    const before = await releaseDirs();
    const watch = updateWatch({ location, self, ready: () => true, busy: () => false });
    const answer = await watch.check({ now: true });
    assert.deepEqual([answer.latest, answer.upgradable, answer.blocked, answer.requiredBase, answer.staged], ['0.3.0-rc.5.dev.1', false, 'base-required', 6, undefined]);
    await delay(100);
    assert.deepEqual(await releaseDirs(), before);
    assert.ok(!ch.requests.some(url => url.includes('/blobs/')));
    watch.stop();
  });

  test('a newer release is downloaded, installed and named in staged.json, not switched to; the upgrade takes it without the channel', async t => {
    const ch = await serve(t);
    await useImage(ch, { dev: true, channel: 'dev' });
    await put(ch, 'rc', '0.3.0-rc.4');
    const watch = updateWatch({ location, self, ready: () => true, busy: () => false });
    const first = await watch.check({ now: true });
    assert.deepEqual([first.latest, first.channel, first.staged], ['0.3.0-rc.4', 'rc', 'downloading']);
    // The download goes on; the upgrade joins it instead of starting again.
    const taken = await watch.take('0.3.0-rc.4');
    assert.equal(taken.candidate.version, '0.3.0-rc.4');
    assert.deepEqual(readStaged(location), taken.candidate);
    assert.ok(existsSync(join(location.releases, taken.candidate.id, '.release.json')));
    assert.equal((await watch.check()).staged, 'ready');
    assert.deepEqual(JSON.parse(readFileSync(location.selection, 'utf8')).current.id, self.id, 'nothing switched');
    // Offline now: the staged release is still handed over, with no request at all.
    ch.down = true;
    const requests = ch.requests.length;
    assert.equal((await watch.take('0.3.0-rc.4')).candidate.id, taken.candidate.id);
    assert.equal(ch.requests.length, requests);
    // An offline check keeps the last answer and says nothing new.
    await assert.rejects(watch.check({ now: true }), /channel-unavailable/);
    assert.equal((await watch.check()).staged, 'ready');
    // A newer one replaces it: installed, staged.json moves, the older directory goes.
    ch.down = false;
    await put(ch, 'dev', '0.3.0-rc.5.dev.1');
    assert.equal((await watch.check({ now: true })).latest, '0.3.0-rc.5.dev.1');
    const next = await watch.take('0.3.0-rc.5.dev.1');
    assert.deepEqual(readStaged(location), next.candidate);
    assert.equal(existsSync(join(location.releases, taken.candidate.id)), false);
    watch.stop();
  });

  test('a release this one already passed is no staged release: staged.json goes when the watch starts', async t => {
    await writeFile(join(c, 'staged.json'), JSON.stringify({ version: '0.3.0-rc.3', id: randomUUID() }));
    const watch = updateWatch({ location, self, ready: () => true, busy: () => false });
    await delay(50);
    assert.equal(readStaged(location), undefined);
    watch.stop();
  });

  test('while another operation holds the release directory, a check answers but downloads nothing', async t => {
    const ch = await serve(t);
    await useImage(ch, { dev: false, channel: 'rc' });
    await put(ch, 'rc', '0.3.0-rc.6');
    const watch = updateWatch({ location, self, ready: () => true, busy: () => true });
    const answer = await watch.check({ now: true });
    assert.deepEqual([answer.latest, answer.upgradable, answer.staged], ['0.3.0-rc.6', true, undefined]);
    assert.ok(!ch.requests.some(url => url.includes('/blobs/')));
    watch.stop();
  });

  test('the host checks by itself: offline at first, it tries again later (no page involved) and downloads once the channel answers', async t => {
    const ch = await serve(t);
    await useImage(ch, { dev: false, channel: 'rc' });
    await put(ch, 'rc', '0.3.0-rc.7');
    ch.down = true;
    const watch = updateWatch({ location, self, ready: () => true, busy: () => false });
    watch.start();
    await delay(150);
    assert.equal(readStaged(location)?.version === '0.3.0-rc.7', false);
    ch.down = false;
    for (let i = 0; i < 100 && readStaged(location)?.version !== '0.3.0-rc.7'; i++) await delay(50);
    assert.equal(readStaged(location)?.version, '0.3.0-rc.7');
    assert.equal((await watch.check()).staged, 'ready');
    watch.stop();
  });

  /** This process's install children running now (stage-child.mjs) with their nice value (/proc/<pid>/stat field 19). */
  async function installChildren() {
    const found = [];
    for (const pid of (await readdir('/proc')).filter(name => /^\d+$/.test(name))) {
      try {
        if (!(await readFile(`/proc/${pid}/cmdline`, 'utf8')).includes('stage-child.mjs')) continue;
        const fields = (await readFile(`/proc/${pid}/stat`, 'utf8')).replace(/^.*\) /s, '').split(' ');
        if (Number(fields[1]) === process.pid) found.push(Number(fields[16]));
      } catch { /* gone meanwhile */ }
    }
    return found;
  }

  test('verifying and unpacking run in a child at the lowest CPU and disk priority; the download keeps its one speed', async t => {
    const ionice = spawnSync('ionice', ['-c', '2', '-n', '7', 'true']).status === 0;
    const command = stageCommand('/node');
    assert.deepEqual(command.slice(0, 3), ['nice', '-n', '19']);
    assert.deepEqual(command.slice(3, ionice ? 8 : 3), ionice ? ['ionice', '-c', '2', '-n', '7'] : []);
    assert.deepEqual(command.slice(-2), ['/node', new URL('../stage-child.mjs', import.meta.url).pathname]);
    const ch = await serve(t);
    await useImage(ch, { dev: false, channel: 'rc' });
    await put(ch, 'rc', '0.3.0-rc.9');
    const held = Promise.withResolvers();
    ch.hold = held.promise;
    const watch = updateWatch({ location, self, ready: () => true, busy: () => false });
    assert.equal((await watch.check({ now: true })).staged, 'downloading');
    let children = [];
    for (let i = 0; i < 500 && !children.length; i++) { await delay(20); children = await installChildren(); }
    assert.deepEqual(children, [19]);
    held.resolve();
    assert.equal((await watch.take('0.3.0-rc.9')).candidate.version, '0.3.0-rc.9');
    watch.stop();
  });

  test('「更新到 X」 with nothing downloaded yet runs the same check and download, then hands the release over', async t => {
    const ch = await serve(t);
    await useImage(ch, { dev: false, channel: 'rc' });
    await put(ch, 'rc', '0.3.0-rc.10');
    const watch = updateWatch({ location, self, ready: () => true, busy: () => true });
    const { candidate } = await watch.take('0.3.0-rc.10');
    assert.equal(candidate.version, '0.3.0-rc.10');
    assert.deepEqual(readStaged(location), candidate);
    await assert.rejects(watch.take('0.3.0-rc.99'), /channel-version-changed/);
    watch.stop();
  });

  test('a download, a switch and a revert never run together: a revert stops the running download, and while it holds the release directory nothing downloads', async t => {
    const ch = await serve(t);
    await useImage(ch, { dev: false, channel: 'rc' });
    await put(ch, 'rc', '0.3.0-rc.11');
    const held = Promise.withResolvers();
    ch.hold = held.promise;
    let busy = false;
    const watch = updateWatch({ location, self, ready: () => true, busy: () => busy });
    assert.equal((await watch.check({ now: true })).staged, 'downloading');
    for (let i = 0; i < 500 && !(await installChildren()).length; i++) await delay(20);
    assert.equal((await installChildren()).length, 1, 'the download is under way');
    // The revert (it holds the operation lock) first stops the download: its child is gone before the revert goes on.
    busy = true;
    await watch.take();
    assert.deepEqual(await installChildren(), []);
    assert.notEqual(readStaged(location)?.version, '0.3.0-rc.11');
    held.resolve();
    ch.hold = undefined;
    const blobs = ch.requests.filter(url => url.includes('/blobs/')).length;
    const answer = await watch.check({ now: true });
    assert.equal(answer.staged, undefined);
    await delay(200);
    assert.equal(ch.requests.filter(url => url.includes('/blobs/')).length, blobs);
    watch.stop();
  });

  test('without room on the state volume for the install nothing is downloaded; the answer says so', async t => {
    const small = join(root, 'small');
    await mkdir(small);
    assert.equal(spawnSync('mount', ['-t', 'tmpfs', '-o', 'size=64m', 'tmpfs', small]).status, 0);
    t.after(() => spawnSync('umount', [small]));
    await mkdir(join(small, 'releases'));
    await writeFile(join(small, 'selection.json'), readFileSync(location.selection));
    const tight = { ...location, root: small, releases: join(small, 'releases'), downloads: join(small, 'downloads'),
      selection: join(small, 'selection.json'), transition: join(small, 'transition.json') };
    const ch = await serve(t);
    await useImage(ch, { dev: false, channel: 'rc' });
    await put(ch, 'rc', '0.3.0-rc.12');
    const watch = updateWatch({ location: tight, self, ready: () => true, busy: () => false });
    await watch.check({ now: true });
    await assert.rejects(watch.take('0.3.0-rc.12'), /download-space/);
    const answer = await watch.check();
    assert.equal(answer.staged, undefined);
    assert.ok(answer.space.needBytes > answer.space.availableBytes && answer.space.availableBytes > 0, JSON.stringify(answer.space));
    assert.ok(!ch.requests.some(url => url.includes('/blobs/')));
    assert.equal(readStaged(tight), undefined);
    watch.stop();
  });

  test('a stopped install ends through its own cleanup, however many SIGTERMs come (stage 0\'s to the group, then the supervisor\'s)', async t => {
    const ch = await serve(t);
    await useImage(ch, { dev: false, channel: 'rc' });
    // Its own web tree: no component an installed release could lend, so the install has to download.
    const published = await publish(work, signer, '0.3.0-rc.13', { ...files, 'web/index.html': ['<title>rc.13</title>', 0o100644] },
      { mutate: payload => { payload.channel = 'rc'; } });
    for (const [name, bytes] of published.files) if (name !== 'manifest.json') ch.blobs.set(name, bytes);
    const held = Promise.withResolvers();
    ch.hold = held.promise;
    t.after(() => held.resolve());
    const [command, ...args] = stageCommand();
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', chunk => { err += chunk; });
    const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
    const info = { version: '0.3.0-rc.13', envelope: JSON.parse(published.envelope),
      components: published.components.map(item => ({ ...item, root: { pf: 'bin' }[item.name] ?? item.name })) };
    // Two SIGTERMs apart, each taken: the child is still there to clean up, and then stops without installing.
    await delay(300);
    child.kill('SIGTERM');
    await delay(300);
    child.kill('SIGTERM');
    await delay(300);
    assert.equal(child.exitCode, null, 'a second SIGTERM did not end it');
    child.stdin.end(`${JSON.stringify({ location, root: '/channels/rc', info, origins: [ch.origin], exclude: [self.id] })}\n`);
    assert.deepEqual(await closed, { code: 1, signal: null }, err);
        assert.equal((await readdir(c)).some(name => name.startsWith('.stage-')), false);
  });
}
