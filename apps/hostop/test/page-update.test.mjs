// A real update from the page: an installed host downloads the next version, hostop swaps it, the page follows over HTTP.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, cpSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { updateChannel } from '../../../test/fixtures/update-channel.ts';
import { buildHostop } from '../build.mjs';

const repo = fileURLToPath(new URL('../../..', import.meta.url));
const linux = join(repo, 'apps/hostop/linux.ts');
const [installed, next, broken] = [1, 2, 3].map(n => `0.3.0-dev.20261226.${n}`);
const options = { skip: process.platform !== 'linux', timeout: 180_000 };
const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';

// Short: the engine's socket lies below it.
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pu-'))), home = join(dir, 'home');
const install = join(home, '.local/lib/polyforge'), host = join(home, '.local/state/polyforge/station/host');
const served = new Map(), channel = updateChannel();
const dl = createServer((req, res) => { const bytes = served.get(req.url); res.writeHead(bytes ? 200 : 404, { 'content-length': bytes?.length ?? 0 }).end(bytes); });
let base, cookie;

const json = path => JSON.parse(readFileSync(join(host, path), 'utf8'));
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** Three consecutive free ports, below those the system hands out. */
async function freePorts() {
  for (;;) {
    const port = 20_000 + 5 * Math.floor(Math.random() * 2_000);
    const three = [port, port + 1, port + 2].map(at => createServer().listen(at, '127.0.0.1'));
    try { await Promise.all(three.map(server => once(server, 'listening'))); return port; }
    catch { /* try others */ }
    finally { for (const server of three) server.close(); }
  }
}

/** The host package of `installed`, built from this tree. */
async function build(tree) {
  for (const part of ['bin', 'runtime/bin', 'station', 'web', 'hostop', 'tailscale']) mkdirSync(join(tree, part), { recursive: true });
  copyFileSync(process.execPath, join(tree, 'runtime/bin/node'));
  execFileSync(process.execPath, [join(repo, 'apps/station/bundle/build-station.mjs'), '--out', join(tree, 'station'), '--version', installed]);
  execFileSync(process.execPath, [join(repo, 'apps/pf/scripts/build.mjs'), '--outfile', join(tree, 'bin/pf.mjs'), '--version', installed]);
  // Only the account's home is redirected: every path of the host follows from it.
  await buildHostop(join(tree, 'hostop/hostop.mjs'), [{ name: 'fixture-account', setup(builder) {
    builder.onResolve({ filter: /^\.\/linux\.ts$/ }, () => ({ path: 'fixture', namespace: 'fixture' }));
    builder.onLoad({ filter: /./, namespace: 'fixture' }, () => ({ resolveDir: dir, contents: `
      export * from ${JSON.stringify(linux)};
      export const nssAccount = async () => ({ name: 'fixture', uid: 1000, home: ${JSON.stringify(home)} });` }));
  } }]);
  channel.redirect(join(tree, 'station'), `http://127.0.0.1:${dl.address().port}`);
  copyFileSync(join(repo, 'apps/hostop/test/fake-aihub.mjs'), join(tree, 'bin/aihub.mjs'));
  writeFileSync(join(tree, 'bin/pf'), `#!/bin/sh
bin="\${0%/*}"
if [ "$1" = aihub ]; then shift; exec "$bin/../runtime/bin/node" "$bin/aihub.mjs" "$@"; fi
exec "$bin/../runtime/bin/node" "$bin/pf.mjs" "$@"
`, { mode: 0o755 });
  cpSync(join(repo, 'workflows'), join(tree, 'workflows'), { recursive: true });
  writeFileSync(join(tree, 'web/index.html'), '<!doctype html>page');
  for (const file of ['tailscale', 'tailscaled', 'LICENSE']) writeFileSync(join(tree, 'tailscale', file), '');
}

/** The tree of `installed` as `version`'s; the runtime is the same file. */
function stamp(from, tree, version, release = {}) {
  const runtime = 'runtime/bin/node';
  cpSync(from, tree, { recursive: true, filter: path => path !== join(from, runtime) });
  linkSync(join(from, runtime), join(tree, runtime));
  for (const file of ['station/station.mjs', 'bin/pf.mjs']) {
    writeFileSync(join(tree, file), readFileSync(join(from, file), 'utf8').replaceAll(installed, version));
  }
  writeFileSync(join(tree, '.release.json'), JSON.stringify({ version, platform: `linux/${arch}`, minClient: '0.3.0-rc.5', ...release }));
}

/** Puts `version` on the dev channel. */
function publish(version, change = () => {}) {
  const tree = join(dir, version), tar = `${tree}.tar`, series = `/channels/dev/bundle/linux-${arch}`;
  stamp(join(dir, 'built'), tree, version);
  change(tree);
  execFileSync('tar', ['-cf', tar, '-C', tree, ...readdirSync(tree)]);
  const bytes = readFileSync(tar);
  served.set(`${series}/${version}/polyforge-host-${version}-linux-${arch}.tar`, bytes);
  served.set(`${series}/manifest.json`, Buffer.from(channel.manifest('dev', version, bytes)));
}

const call = (path, method = 'GET') => fetch(base + path, { method, headers: { cookie, origin: base } });
const answer = async path => (await call(path)).json();

/** Follows the update over HTTP as the page does, the station's restart included, to its end. */
async function follow(signal) {
  const seen = [];
  for (;;) {
    const progress = await answer('/api/host/update').catch(() => undefined);
    if (progress) seen.push(progress);
    if (progress && progress.status !== 'running') return seen;
    await sleep(100, undefined, { signal });
  }
}

before(async () => {
  if (options.skip) return;
  dl.listen(0, '127.0.0.1');
  await once(dl, 'listening');
  await build(join(dir, 'built'));
  const release = join(install, 'releases', installed), port = await freePorts();
  mkdirSync(join(install, 'releases'), { recursive: true });
  mkdirSync(host, { recursive: true, mode: 0o700 });
  stamp(join(dir, 'built'), release, installed, { source: { type: 'channel', sha256: 'a'.repeat(64) } });
  base = `http://127.0.0.1:${port}`;
  writeFileSync(join(host, 'host.json'), JSON.stringify({ port, aihubPort: port + 2, origin: base, preview: `http://127.0.0.1:${port + 1}` }));
  const done = spawnSync(join(release, 'runtime/bin/node'), [join(release, 'hostop/hostop.mjs'), 'install', '--op', 'op_install', '--to', installed, '--client', 'test'],
    { env: { HOME: home, PATH: '/usr/bin:/bin' }, encoding: 'utf8' });
  assert.equal(done.status, 0, `${done.stderr}${readFileSync(join(host, 'ops/op_install.jsonl'), 'utf8')}`);
  const login = await fetch(`${base}/api/web-auth`, { method: 'POST', headers: { origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({ password: readFileSync(join(host, 'host-key'), 'utf8').trim() }) });
  cookie = login.headers.get('set-cookie').split(';')[0];
}, options);

after(async () => {
  for (const record of ['host-op.json', 'supervisor.json']) {
    let pid;
    try { ({ pid } = json(record)); process.kill(pid, 'SIGTERM'); } catch { continue; }
    while (alive(pid)) await sleep(50);
  }
  dl.close();
  dl.closeAllConnections();
  rmSync(dir, { recursive: true, force: true });
}, { timeout: 120_000 });

test('the page updates its own host', options, async t => {
  publish(next);
  const older = '0.3.0-dev.20261225.9', olderSnapshot = '20261225T000000Z-before-update';
  mkdirSync(join(install, 'releases', older), { recursive: true });
  mkdirSync(join(install, 'releases', '.dl'), { recursive: true });
  for (const ext of ['tar', 'lock', 'status']) writeFileSync(join(install, 'releases', '.dl', `${older}.${ext}`), '');
  const snapshotRoot = join(home, '.local/state/polyforge/station/aihub/snapshots');
  mkdirSync(join(snapshotRoot, olderSnapshot), { recursive: true });
  assert.deepEqual(await answer('/api/host/update/candidate'), { version: next, channel: 'dev' });
  const click = await call('/api/host/update', 'POST');
  assert.deepEqual([click.status, await click.json()], [200, { ok: true }]);
  const seen = await follow(t.signal), end = seen.at(-1);
  assert.equal(end.status, 'committed', JSON.stringify(end));
  assert.equal(end.op.to, next);
  const releases = () => readdirSync(join(install, 'releases')).sort();
  const packages = () => readdirSync(join(install, 'releases', '.dl')).sort();
  const snapshots = () => readdirSync(snapshotRoot).sort();
  const kept = ['.dl', installed, next].sort();
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && (JSON.stringify(releases()) !== JSON.stringify(kept) || packages().length !== 0 ||
    !snapshots().includes(olderSnapshot) || snapshots().length < 2)) await sleep(50);
  assert.deepEqual(releases(), kept);
  assert.deepEqual(packages(), []);
  const remaining = snapshots();
  assert.deepEqual([remaining.includes(olderSnapshot), remaining.length >= 2], [true, true], `snapshots remaining: ${JSON.stringify(remaining)}`);
  assert.deepEqual([...new Set(seen.map(({ op }) => op.id))], [end.op.id]);
  assert.equal((await answer('/api/version')).version, next);
  assert.equal((await answer('/api/web-auth')).authenticated, true);
  assert.equal(await answer('/api/host/update/candidate'), null);
  const at = (step, ev) => Date.parse(end.events.find(event => event.step === step && event.ev === ev).t);
  const stopped = at('stop', 'done') - at('stop', 'start');
  t.diagnostic(`services stopped in ${stopped} ms, started again ${at('start', 'done') - at('stop', 'start')} ms after the stop began`);
  assert.ok(stopped < 10_000, `stopping took ${stopped} ms`);
});

test('a version that fails goes back and is not offered again', options, async t => {
  const { version } = await answer('/api/version');
  publish(broken, tree => writeFileSync(join(tree, 'bin/migrate-fails'), ''));
  assert.deepEqual(await answer('/api/host/update/candidate'), { version: broken, channel: 'dev' });
  assert.equal((await call('/api/host/update', 'POST')).status, 200);
  const end = (await follow(t.signal)).at(-1);
  // Without a reason of the host's, the page writes its own sentence for a rollback.
  assert.deepEqual([end.status, end.op.to, end.reason], ['rolled-back', broken, undefined], JSON.stringify(end));
  assert.ok(end.events.some(({ step, code }) => step === 'migrate' && code === 'aihub-migrate-failed'));
  assert.equal((await answer('/api/version')).version, version);
  assert.equal((await answer('/api/web-auth')).authenticated, true);
  assert.equal(await answer('/api/host/update/candidate'), null);
  const late = await call('/api/host/update', 'POST');
  assert.deepEqual([late.status, (await late.json()).error], [409, '没有可更新的版本，请刷新页面。']);
});
