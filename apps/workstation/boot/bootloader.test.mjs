// carries: cmd/bootloader, internal/bootloader (CONTRACT.md §I1, §I2, 附录 I) and its fake stage 1 under test/fixtures/.
// Hermetic: temporary image + state volume per test; the only network is the harness's test channel on 127.0.0.1 (run
// the file inside `unshare -n` with lo up, or a --network none container). Long durations are moved with the warp clock
// (PF_BOOT_TEST_WARP_FD), never slept. Power-loss matrix: bootloader.powerloss.test.mjs; mutation checks:
// test/mutate.mjs; the tree vectors and the release order: internal/bootloader's Go tests.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync,
  unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { IMAGE, KEY_ID, LEVEL, NODE_ARGS, PLATFORM, STAGE0, delay, events, holdLock, image, jsonl, nodeWrapper, randomUUID,
  waitFor } from './test/harness.mjs';
import { TEST_PUBLIC_KEY_PEM } from './test/vectors/make-vectors.mjs';
import { startProxy } from '../launcher/test/proxy.mjs';
import { zipBytes } from './test/zip-writer.mjs';

const V = n => `0.3.0-dev.${n}`;
const concurrent = { concurrency: 8 };

/** current=V(27) running; on start it requests KIND to TO (default V(28)) and exits 75. */
function switching(t, { kind = 'upgrade', toPlan, toVersion = V(28), previous, toTree } = {}) {
  const img = image(t);
  const from = img.release(V(27));
  const to = img.release(toVersion, { stash: true, tree: toTree });
  const prev = previous && img.release(previous);
  img.write('selection.json', { current: from, previous: prev ?? null, pending: null });
  img.plan(from.version, [['cleanup'], ['alive', 10], ['send', 'READY'], ['request', { kind, to: toVersion }], ['wait']]);
  if (toPlan) img.plan(to.version, toPlan, { mode: { upgrade: 'trial', revert: 'revert' }[kind] ?? 'trial' });
  return { img, from, to, prev };
}

describe('§I1.7 release verification', concurrent, () => {
  /** What boot makes of the volume's current release R (EDIT may change its directory first): ok or the code. */
  const verdict = async (t, { tree, mutate, signed = true, key, name, edit } = {}) => {
    const img = image(t);
    const r = img.release(V(30), { tree, mutate, signed, key, name });
    edit?.(join(img.c, 'releases', r.id));
    img.write('selection.json', { current: r, previous: null, pending: null });
    const h = img.boot();
    const e = await waitFor(() => h.events('release-verified')[0] ?? h.events('release-rejected')[0], 'a verdict');
    await h.stop();
    return e.event === 'release-verified' ? 'ok' : e.code;
  };
  const rewrite = (fn) => dir => { const doc = JSON.parse(readFileSync(join(dir, '.release.json'))); fn(doc); writeFileSync(join(dir, '.release.json'), JSON.stringify(doc)); };
  test('a signed release passes; every defect has its code', async t => {
    const other = generateKeyPairSync('ed25519').privateKey;
    const cases = [
      ['ok', {}],
      ['release-missing', { edit: dir => rmSync(dir, { recursive: true }) }],
      ['release-missing', { edit: dir => { rmSync(dir, { recursive: true }); symlinkSync('/tmp', dir); } }],
      ['release-signature-invalid', { key: other, name: 'test' }],
      ['release-signature-invalid', { key: other, name: 'dev' }],
      ['release-signature-invalid', { edit: rewrite(doc => { doc.envelope.signature = Buffer.alloc(64, 1).toString('base64'); }) }],
      ['release-signature-invalid', { edit: rewrite(doc => {
        doc.envelope.payload = Buffer.from(Buffer.from(doc.envelope.payload, 'base64').toString().replace('"bundle"', '"bundlf"')).toString('base64'); }) }],
      ['release-manifest-invalid', { mutate: p => { p.channel = 'beta'; } }],
      ['release-manifest-invalid', { mutate: p => { p.platform = 'linux/s390x'; } }],
      ['release-manifest-invalid', { mutate: p => { p.version = V(31); } }],          // version differs from R
      ['release-manifest-invalid', { mutate: p => { p.components.pop(); } }],
      ['release-manifest-invalid', { mutate: p => { p.components = p.components.filter(c => c.name !== 'runtime'); } }],
      ['release-manifest-invalid', { mutate: p => { p.schema = 1; } }],
      ['release-manifest-invalid', { mutate: p => { p.kind = 'installer'; } }],
      ['release-manifest-invalid', { mutate: p => { delete p.components[0].tree; } }],
      ['release-manifest-invalid', { edit: rewrite(doc => { doc.extra = 1; }) }],
      ['base-too-old', { mutate: p => { p.requires.base = LEVEL + 1; } }],
      ['release-tree-mismatch', { edit: dir => writeFileSync(join(dir, 'web/index.html'), 'changed\n') }],
      ['release-tree-mismatch', { edit: dir => writeFileSync(join(dir, 'station/extra.js'), '') }],
      ['release-tree-mismatch', { edit: dir => unlinkSync(join(dir, 'workflows/README.md')) }],
      ['release-tree-mismatch', { edit: dir => chmodSync(join(dir, 'web/index.html'), 0o700) }],
      ['release-tree-mismatch', { edit: dir => writeFileSync(join(dir, 'runtime/bin/node'), nodeWrapper(1)) }],
      ['release-layout-invalid', { edit: dir => symlinkSync('index.html', join(dir, 'web/link')) }],
      ['release-layout-invalid', { edit: dir => writeFileSync(join(dir, 'extra'), '') }],
      ['release-layout-invalid', { edit: dir => writeFileSync(join(dir, 'bin/pf2'), '') }],
      ['release-layout-invalid', { tree: { omit: ['settle.mjs'] } }],
      ['release-layout-invalid', { tree: { files: { 'runtime/bin/node': [nodeWrapper(), 0o600] } } }],   // signed without its exec bit
      ['release-unsigned', { signed: false }],
    ];
    const got = await Promise.all(cases.map(([, options]) => verdict(t, options)));
    assert.deepEqual(got, cases.map(([expected]) => expected));
  });
  test('an installed release signed for release, rc or dev boots under the image\'s channel', async t => {
    for (const channel of ['release', 'rc', 'dev']) assert.equal(await verdict(t, { mutate: p => { p.channel = channel; } }), 'ok', channel);
  });
  test('light verification (forwarding) skips the tree digests but not the signature, the launcher files or the release Node', t => {
    const img = image(t);
    const r = img.release(V(30));
    const dir = join(img.c, 'releases', r.id);
    img.write('selection.json', { current: r, previous: null, pending: null });
    writeFileSync(join(dir, 'web/index.html'), 'changed\n');
    assert.equal(img.run(['check']).status, 0);
    unlinkSync(join(dir, 'runtime/bin/node'));
    assert.deepEqual([img.run(['check']).status, img.run(['check']).last], [4, 'release-layout-invalid']);
  });
});

describe('§I1.1 image check, §I1.18 usage', concurrent, () => {
  test('a bad base.json or channel.json is image-invalid (exit 4) for every subcommand', t => {
    const bad = [
      { base: { level: 0, version: IMAGE, platform: PLATFORM, stage0: STAGE0 } },
      { base: { level: LEVEL - 1, version: IMAGE, platform: PLATFORM, stage0: STAGE0 } },   // the level is stage 0's own
      { base: { level: LEVEL, version: IMAGE, platform: 'linux/s390x', stage0: STAGE0 } },
      { base: { level: LEVEL, version: IMAGE, platform: PLATFORM } },                // stage0 is required…
      { base: { level: LEVEL, version: IMAGE, platform: PLATFORM, stage0: STAGE0 - 1 } },   // …and is this implementation's
      { channel: { origin: 'http://x', path: '/bundle/dev2', publicKeyPem: TEST_PUBLIC_KEY_PEM } },
      { channel: { channel: 'test', origins: ['https://x'], root: '/c', keyId: 'test-0000000000000000', publicKeyPem: TEST_PUBLIC_KEY_PEM } },
      { channel: { channel: 'test', origins: ['https://x/'], root: '/c', keyId: KEY_ID, publicKeyPem: TEST_PUBLIC_KEY_PEM } },
    ];
    for (const opts of bad) {
      const img = image(t, opts);
      for (const args of [['status'], ['boot'], ['aihub', 'status']]) {
        const r = img.run(args);
        assert.equal(r.status, 4, JSON.stringify(opts));
        assert.equal(r.last, 'image-invalid');
      }
    }
  });
  test('usage errors exit 2; boot while another process holds the lock exits 3 lock-held', t => {
    const img = image(t);
    for (const args of [[], ['supervise'], ['boot', 'x'], ['status', '--json'], ['self-check', 'x'], ['revert'], ['revert', '--to', randomUUID()],
      ['revert', '--expect-current', 'x', '--to', randomUUID()]]) {
      const r = img.run(args);
      assert.equal(r.status, 2, args.join(' '));
      assert.equal(r.last, 'usage');
    }
    const unlock = holdLock(join(img.c, 'supervisor.lock'));
    const r = img.run(['boot']);
    unlock();
    assert.equal(r.status, 3);
    assert.equal(r.last, 'lock-held');
    assert.equal(img.exists('selection.json'), false);
  });
});

describe('§I1.8 starting stage 1, 附录 B2 first boot of an empty volume (the channel Bundle)', concurrent, () => {
  test('boot, under any umask, makes <c> 0700, HOME 0700 (also an existing one) and supervisor.lock 0600, and holds the lock', async t => {
    const img = image(t);
    rmSync(img.c, { recursive: true });
    const home = join(img.root, 'home');
    mkdirSync(home, { mode: 0o755 });
    chmodSync(home, 0o755);
    const proc = spawn('sh', ['-c', 'umask 077; exec "$0" boot', img.bootloader], { env: { ...img.env, HOME: home }, stdio: 'ignore' });
    t.after(() => proc.kill('SIGKILL'));
    await waitFor(() => existsSync(join(img.c, 'boot-state.json')));
    assert.deepEqual([join(img.c), home].map(dir => statSync(dir).mode & 0o777), [0o700, 0o700]);
    assert.equal(statSync(join(img.c, 'supervisor.lock')).mode & 0o777, 0o600);
    assert.equal(img.run(['status']).json.live, true, 'the running boot holds the lock');
    const second = img.run(['boot']);
    assert.deepEqual([second.status, second.last], [3, 'lock-held']);
    proc.kill('SIGTERM');
  });
  test('invoked as pf (the image\'s /usr/local/bin/pf link) it is run-pf', t => {
    const img = image(t);
    const cur = img.release(V(28));
    img.write('selection.json', { current: cur, previous: null, pending: null });
    symlinkSync(img.bootloader, join(img.root, 'pf'));
    const r = spawnSync(join(img.root, 'pf'), ['--json', 'version'], { env: img.env, encoding: 'utf8' });
    assert.deepEqual([r.status, r.stdout], [0, 'fake-pf --json version password=unset\n'], r.stderr);
  });
  test('AC4: an image without python3, unzip, flock or Node installs the first Bundle and starts it on the Bundle\'s Node', {
    skip: process.getuid?.() !== 0 && 'needs root (a mount namespace)',
  }, async t => {
    const img = image(t);
    const ch = await img.serve();
    ch.publish(V(28));
    // In a private mount namespace every interpreter and archiver an image could offer is an empty, unreadable file,
    // and /opt (the old image Node's place) is empty: stage 0 needs none of them. The test's own Node, which the
    // release's runtime/bin/node wrapper runs, stays where it is.
    const hide = ['/usr/bin/python3', '/usr/bin/python3.12', '/usr/bin/unzip', '/usr/bin/flock', '/usr/local/bin/node', '/usr/bin/node']
      .filter(path => existsSync(path) && !process.execPath.startsWith(path));
    const script = [...hide.map(path => `mount --bind /dev/null ${path}`),
      ...(process.execPath.startsWith('/opt/') ? [] : ['mount -t tmpfs tmpfs /opt']), 'exec "$0" boot'].join('; ');
    const proc = spawn('unshare', ['--mount', 'sh', '-c', script, img.bootloader], { env: img.env, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', chunk => { stderr += chunk; });
    t.after(() => proc.kill('SIGKILL'));
    await waitFor(() => img.read('boot-state.json')?.running?.ready, () => stderr);
    const sel = img.read('selection.json');
    assert.equal(sel.current.version, V(28));
    assert.equal(img.runs().at(-1).node, join(img.c, 'releases', sel.current.id, 'runtime/bin/node'));
    proc.kill('SIGTERM');
  });
  test('first boot downloads the signed Bundle, installs it and starts it with the exact argv, cwd, fds, process group, umask and env', async t => {
    const img = image(t);
    const ch = await img.serve();
    const b = ch.publish(V(28));
    img.env.PF_BOOT_LEFTOVER = 'x';
    const h = img.boot();
    await h.until('ready');
    const sel = img.read('selection.json');
    assert.deepEqual(Object.keys(sel), ['current', 'previous', 'pending']);
    assert.equal(sel.current.version, V(28));
    assert.deepEqual([sel.previous, sel.pending], [null, null]);
    assert.ok(h.events('release-install', { id: sel.current.id, version: V(28) }).length);
    const dir = join(img.c, 'releases', sel.current.id);
    assert.equal(readFileSync(join(dir, '.release.json'), 'utf8'), `${JSON.stringify({ schema: 1, envelope: b.envelope })}\n`);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(statSync(join(dir, 'bin/pf')).mode & 0o777, 0o700);
    assert.equal(statSync(join(dir, 'runtime/bin/node')).mode & 0o777, 0o700);
    assert.equal(statSync(join(dir, 'web/index.html')).mode & 0o777, 0o600);
    assert.equal(existsSync(join(img.c, 'boot-downloads')), false, 'the downloads are gone after the install');
    assert.deepEqual(ch.requests.map(r => r.path.split('/').at(-1)).sort(), ['manifest.json', ...b.blobs.keys()].sort());
    const [run] = img.runs();
    assert.equal(run.node, join(dir, 'runtime/bin/node'), 'the release\'s own Node');
    assert.deepEqual([run.argv[0], ...run.execArgv, run.argv[1]], [process.execPath, ...NODE_ARGS, join(dir, 'station/launcher/supervise.mjs')]);
    assert.equal(run.cwd, dir);
    assert.equal(run.fd0, '/dev/null');
    assert.equal(run.fd3socket, true);
    assert.equal(run.pgid, run.pid);
    assert.equal(run.sid, run.pid);
    assert.equal(run.umask, '0022');
    assert.deepEqual(run.env, { PF_STATION_PASSWORD: 'secret-pw', PF_BOOT_ABI: '1', PF_STATION_LAUNCHER: 'm1', PF_BOOT_MODE: 'normal',
      PF_BOOT_RELEASE: sel.current.id, PF_BOOT_RELEASE_DIR: dir, PF_BOOT_VERSION: V(28), PF_BOOT_FOSTER: '0', PF_BOOT_TRANSITION: '',
      PF_BOOT_BASE_LEVEL: String(LEVEL), PF_BOOT_IMAGE_VERSION: IMAGE, PF_BOOT_STATE_DIR: img.c, PF_BOOT_FD: '3' });
    const state = h.state();
    assert.deepEqual([state.state, state.running.ready, state.install], ['running', true, null]);
    assert.deepEqual([state.image, state.stage0], [{ version: IMAGE, level: LEVEL }, STAGE0]);
    assert.deepEqual(await h.stop(), { code: 0, signal: null });
    assert.equal(h.state().state, 'stopped');
    assert.equal(h.state().running, null);
  });
  test('offline first boot: backoff with the reason in status, nothing selected; installs once the channel answers', async t => {
    const img = image(t);   // channel.json points at a closed port
    let h = img.boot();
    await h.until('install-failed', { code: 'download-network', n: 1 });
    await h.stop();
    const ch = await img.serve({ status: () => 503 });
    ch.publish(V(28));
    h = img.boot();
    await h.until('install-failed', { code: 'download-http-status', n: 1 });
    const status = img.run(['status']).json;
    assert.deepEqual([status.live, status.state, status.selection, status.install.reason, status.install.attempts, status.stage0],
      [true, 'backoff', null, 'download-http-status', 1, STAGE0]);
    assert.equal(img.exists('selection.json'), false);
    assert.deepEqual(readdirSync(join(img.c, 'releases')), []);
    h.warp(1000);
    await h.until('install-failed', { n: 2 });
    ch.status = () => null;
    h.warp(2000);
    await h.until('ready');
    assert.equal(img.read('selection.json').current.version, V(28));
    assert.equal(h.state().install, null);
  });
  test('refused downloads install nothing: other key or key id, other channel, platform or kind, base too old, tree or ZIP mismatch, bad member', async t => {
    const other = generateKeyPairSync('ed25519').privateKey;
    const badZip = (name, bytes) => name === 'web' ? zipBytes([{ name: 'web/../x', data: 'x' }]) : bytes;
    const cases = [
      ['release-signature-invalid', { key: other, name: 'test' }],
      ['release-signature-invalid', { key: other, name: 'dev' }],
      ['release-signature-invalid', { name: 'dev' }],                       // the image key, another key id
      ['release-signature-invalid', {}, ch => { const e = JSON.parse(ch.raw); e.signature = Buffer.alloc(64, 1).toString('base64'); ch.raw = Buffer.from(JSON.stringify(e)); }],
      ['release-signature-invalid', { key: other, name: 'test' }, ch => { const e = JSON.parse(ch.raw); e.key = KEY_ID; ch.raw = Buffer.from(JSON.stringify(e)); }],
      ['release-manifest-invalid', { mutate: p => { p.channel = 'dev'; } }],
      ['release-manifest-invalid', { mutate: p => { p.platform = 'linux/s390x'; } }],
      ['release-manifest-invalid', { mutate: p => { p.kind = 'installer'; } }],
      ['release-manifest-invalid', { mutate: p => { p.components[1].size = 0; } }],
      ['base-too-old', { mutate: p => { p.requires.base = LEVEL + 1; } }],
      ['release-tree-mismatch', { afterTrees: dir => writeFileSync(join(dir, 'web/index.html'), 'not the signed page\n') }],
      ['archive-layout-invalid', { zips: badZip }],
      ['download-digest-mismatch', {}, ch => { const [sha, bytes] = [...ch.blobs].at(-1); ch.blobs.set(sha, Buffer.alloc(bytes.length, 1)); }],
    ];
    await Promise.all(cases.map(async ([code, options, edit]) => {
      const img = image(t);
      const ch = await img.serve();
      ch.publish(V(28), options);
      edit?.(ch);
      const h = img.boot();
      await h.until('install-failed', { code, n: 1 });
      assert.equal(img.exists('selection.json'), false, code);
      assert.deepEqual(readdirSync(join(img.c, 'releases')), [], code);
      assert.equal(img.runs().length, 0, code);
      await h.stop();
    }));
  });
  test('the first boot downloads from the image\'s channel: <c>/update-channel is not stage 0\'s', async t => {
    const img = image(t);
    writeFileSync(join(img.c, 'update-channel'), 'rc\n');
    const ch = await img.serve();
    ch.publish(V(28));
    const h = img.boot();
    await h.until('ready');
    assert.ok(ch.requests.every(r => r.path.startsWith('/channels/test/')));
    await h.stop();
  });
  test('a volume that has a selection makes no channel request', async t => {
    const img = image(t);
    const ch = await img.serve();
    ch.publish(V(28));
    const cur = img.release(V(27));
    img.write('selection.json', { current: cur, previous: null, pending: null });
    const h = img.boot();
    await h.until('ready', { id: cur.id });
    assert.deepEqual(ch.requests, []);
    await h.stop();
  });
  test('a 12 MiB component comes over several Range connections', async t => {
    const img = image(t);
    const ch = await img.serve();
    const b = ch.publish(V(28), { tree: { files: { 'web/big.bin': [randomBytes(12 << 20), 0o600] } } });
    const h = img.boot();
    await h.until('ready');
    const web = JSON.parse(Buffer.from(b.envelope.payload, 'base64')).components.find(c => c.name === 'web').sha256;
    const ranges = new Set(ch.requests.filter(r => r.path.endsWith(web)).map(r => r.range));
    assert.ok(ranges.size >= 5 && ranges.has('bytes=0-0'), [...ranges].join());
    await h.stop();
  });
  test('附录 E: behind a proxy the first boot gets the manifest and the ZIPs through HTTP_PROXY; NO_PROXY goes directly; an unparseable proxy is download-proxy-invalid and a 407 download-proxy-refused, never its text', async t => {
    const proxy = await startProxy(t, { hosts: { 'channel.invalid': '127.0.0.1' } });
    const img = image(t);
    const ch = await img.serve();
    const b = ch.publish(V(28));
    const shas = JSON.parse(Buffer.from(b.envelope.payload, 'base64')).components.map(c => c.sha256);
    const channelFile = join(img.bootstrap, 'channel.json');
    const behind = ch.origin.replace('127.0.0.1', 'channel.invalid');
    writeFileSync(channelFile, JSON.stringify({ ...JSON.parse(readFileSync(channelFile, 'utf8')), origins: [behind] }));
    // Without the variables channel.invalid is out of reach; a proxy URL Node cannot parse fails before any request.
    let h = img.boot();
    await h.until('install-failed', { code: 'download-network', n: 1 });
    await h.stop();
    h = img.boot({ env: { HTTP_PROXY: 'http://user:s3cret@[bad' } });
    await h.until('install-failed', { code: 'download-proxy-invalid', n: 1 });
    await h.stop();
    assert.ok(!h.stderr.includes('s3cret') && !JSON.stringify(h.state()).includes('s3cret'), h.stderr);
    assert.deepEqual([ch.requests, proxy.log], [[], []]);
    // A proxy that answers 407 (Proxy Authentication Required): download-proxy-refused, install.reason says so, no
    // credentials in the log or boot-state.
    const refusing = await startProxy(t, { hosts: { 'channel.invalid': '127.0.0.1' }, deny: true });
    h = img.boot({ env: { HTTP_PROXY: refusing.withAuth('user', 's3cret') } });
    await h.until('install-failed', { code: 'download-proxy-refused', n: 1 });
    await h.stop();
    assert.equal(h.state().install.reason, 'download-proxy-refused');
    assert.ok(!h.stderr.includes('s3cret') && !JSON.stringify(h.state()).includes('s3cret'), h.stderr);
    assert.deepEqual([ch.requests.length, refusing.log.map(entry => entry.target.split('/').pop())], [0, ['manifest.json']]);
    // HTTP_PROXY: the manifest and the four ZIPs come through the proxy, segmented as before.
    h = img.boot({ env: { HTTP_PROXY: proxy.url } });
    await h.until('ready');
    assert.equal(img.read('selection.json').current.version, V(28));
    assert.deepEqual([...new Set(proxy.log.map(entry => entry.target.split('/').pop()))].sort(), ['manifest.json', ...shas].sort());
    assert.ok(proxy.log.every(entry => entry.method === 'GET' && entry.target.startsWith(`${behind}/channels/test/`)));
    assert.equal(ch.requests.length, proxy.log.length);
    await h.stop();
    // NO_PROXY names the origin: a fresh volume installs directly (the proxy variable points at a closed port).
    const direct = image(t);
    const ch2 = await direct.serve();
    ch2.publish(V(28));
    h = direct.boot({ env: { HTTP_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1' } });
    await h.until('ready');
    assert.equal(direct.read('selection.json').current.version, V(28));
    assert.equal(proxy.log.length, ch.requests.length);
    await h.stop();
  });
  test('a final 4xx is not retried; the components already fetched are kept for the next attempt (resume)', async t => {
    const img = image(t);
    const ch = await img.serve();
    const b = ch.publish(V(28));
    const shas = JSON.parse(Buffer.from(b.envelope.payload, 'base64')).components.map(c => c.sha256);
    let gone = true;
    ch.status = path => gone && path.endsWith(shas[2]) ? 404 : null;
    const h = img.boot();
    await h.until('install-failed', { code: 'download-http-status', n: 1 });
    const count = sha => ch.requests.filter(r => r.path.endsWith(sha)).length;
    assert.deepEqual(shas.map(count), [1, 1, 1, 0, 0]);
    assert.deepEqual(readdirSync(join(img.c, 'boot-downloads')).filter(n => n.endsWith('.zip')).sort(), [`${shas[0]}.zip`, `${shas[1]}.zip`].sort());
    gone = false;
    h.warp(1000);
    await h.until('ready');
    assert.deepEqual(shas.map(count), [1, 1, 2, 1, 1]);
  });
  test('SIGTERM while the channel does not answer: the download is aborted, exit 0, nothing selected', async t => {
    const img = image(t);
    const ch = await img.serve({ status: () => 'hang' });
    ch.publish(V(28));
    const h = img.boot();
    await waitFor(() => ch.requests.length);
    const start = Date.now();
    assert.deepEqual(await h.stop(), { code: 0, signal: null });
    assert.ok(Date.now() - start < 5000);
    assert.equal(img.exists('selection.json'), false);
  });
});

describe('§I1.13 switch and trial', concurrent, () => {
  test('upgrade: trial env, commit only after READY + 15 s, COMMITTED sent, old previous pruned', async t => {
    const { img, from, to, prev } = switching(t, { previous: V(20) });
    const h = img.boot();
    await h.until('ready', { id: to.id });
    const tr = img.read('transition.json');
    assert.deepEqual([tr.kind, tr.phase, tr.from, tr.to], ['upgrade', 'trial', from, to]);
    assert.deepEqual(img.read('selection.json'), { current: from, previous: prev, pending: to });
    const trial = img.runs().at(-1);
    assert.deepEqual([trial.env.PF_BOOT_MODE, trial.env.PF_BOOT_TRANSITION, trial.env.PF_BOOT_RELEASE], ['trial', tr.id, to.id]);
    assert.equal(h.state().state, 'trial');
    h.warp(14000);
    await delay(100);
    assert.equal(img.read('transition.json').phase, 'trial');
    h.warp(1000);
    await h.until('trial-commit', { transition: tr.id });
    await waitFor(() => img.recv().some(r => r.line === `COMMITTED ${tr.id}`), 'COMMITTED');
    await waitFor(() => !img.exists('transition.json'), 'stage 1 cleanup');
    assert.deepEqual(img.read('selection.json'), { current: to, previous: from, pending: null });
    const last = h.state().lastOutcome;
    assert.deepEqual([last.outcome, last.kind, last.transition, last.from, last.to, last.reason], ['upgraded', 'upgrade', tr.id, from, to, null]);
    assert.equal(existsSync(join(img.c, 'releases', prev.id)), false);
    await waitFor(() => h.state().state === 'running');
  });
  test('a candidate with another Node commits and then runs on its own Node', async t => {
    const { img, from, to } = switching(t, { toTree: { files: { 'runtime/bin/node': [`${nodeWrapper()}# another Node\n`, 0o700] } } });
    const h = img.boot();
    await h.until('ready', { id: to.id });
    h.warp(15000);
    await h.until('trial-commit');
    const node = r => join(img.c, 'releases', r.id, 'runtime/bin/node');
    assert.notEqual(readFileSync(node(from), 'utf8'), readFileSync(node(to), 'utf8'));
    assert.deepEqual(img.runs().map(r => [r.env.PF_BOOT_RELEASE, r.node]), [[from.id, node(from)], [to.id, node(to)]]);
    assert.deepEqual(img.read('selection.json'), { current: to, previous: from, pending: null });
  });
  test('a candidate whose Node cannot start fails its trial and from runs again on its own Node', async t => {
    const { img, from, to } = switching(t, { toTree: { files: { 'runtime/bin/node': [nodeWrapper(1), 0o700] } } });
    const h = img.boot();
    assert.equal((await h.until('trial-rollback')).reason, 'trial-exit');
    await h.until('start', { id: from.id, mode: 'rollback' });
    await waitFor(() => img.runs().length === 2);
    assert.deepEqual(img.runs().map(r => [r.env.PF_BOOT_MODE, r.node]),
      [['normal', join(img.c, 'releases', from.id, 'runtime/bin/node')], ['rollback', join(img.c, 'releases', from.id, 'runtime/bin/node')]]);
    assert.deepEqual(img.read('selection.json'), { current: from, previous: null, pending: null });
    assert.deepEqual([h.state().lastOutcome.outcome, h.state().lastOutcome.to], ['rolled-back', to]);
  });
  const failures = {
    'exit before READY': [[['alive', 10], ['exit', 3]], 'trial-exit'],
    'exit 0': [[['alive', 10], ['exit', 0]], 'trial-exit'],
    'exit 75': [[['alive', 10], ['exit', 75]], 'trial-exit'],
    'exit 76': [[['alive', 10], ['exit', 76]], 'trial-exit'],
    'killed by a signal': [[['alive', 10], ['kill', 'SIGKILL']], 'trial-exit'],
    'crash within 15 s of READY': [[['alive', 10], ['send', 'READY'], ['sleep', 30], ['exit', 1]], 'trial-exit'],
    'FAIL <code>': [[['alive', 10], ['send', 'FAIL aihub-migrate-failed'], ['wait']], 'aihub-migrate-failed'],
    'FAIL with a bad code': [[['alive', 10], ['send', 'FAIL Bad_Code'], ['wait']], 'stage1-protocol'],
  };
  for (const [name, [steps, reason]] of Object.entries(failures)) {
    test(`trial fails (${name}): rolled-back ${reason}, from restarts in rollback mode and cleans up`, async t => {
      const { img, from, to } = switching(t, { toPlan: steps });
      const h = img.boot();
      const ev = await h.until('trial-rollback');
      assert.equal(ev.reason, reason);
      await h.until('start', { id: from.id, mode: 'rollback' });
      await waitFor(() => !img.exists('transition.json'), 'from cleanup');
      assert.deepEqual(img.read('selection.json'), { current: from, previous: null, pending: null });
      const last = h.state().lastOutcome;
      assert.deepEqual([last.outcome, last.reason, last.to], ['rolled-back', reason, to]);
      assert.equal(img.runs().at(-1).env.PF_BOOT_MODE, 'rollback');
    });
  }
  test('trial watchdog: 60 s without a line', async t => {
    const { img, to } = switching(t, { toPlan: [['send', 'ALIVE'], ['wait']] });
    const h = img.boot();
    await h.until('start', { id: to.id });
    await waitFor(() => img.runs().length === 2);
    await delay(50);
    h.warp(59000);
    await delay(100);
    assert.equal(h.events('trial-rollback').length, 0);
    h.warp(1000);
    assert.equal((await h.until('trial-rollback')).reason, 'trial-watchdog');
  });
  test('trial READY cap: 1800 s of heartbeats without READY', async t => {
    const { img, to } = switching(t, { toPlan: [['alive', 10], ['wait']] });
    const h = img.boot();
    await h.until('start', { id: to.id });
    await h.walk(1790000);
    assert.equal(h.events('trial-rollback').length, 0);
    await h.walk(20000);
    assert.equal((await h.until('trial-rollback')).reason, 'trial-timeout');
  });
  test('rejections: not newer, fails verification, revert target is not previous, requested fallback', async t => {
    const cases = [
      [{ toVersion: V(26) }, 'version-not-newer'],
      [{ kind: 'revert', toVersion: V(26) }, 'revert-target-invalid'],
      [{ kind: 'fallback' }, 'transition-invalid'],
    ];
    for (const [opts, reason] of cases) {
      const { img, from } = switching(t, opts);
      const h = img.boot();
      assert.equal((await h.until('transition-rejected')).reason, reason);
      await h.until('start', { id: from.id, mode: 'rollback' });
      assert.equal(h.state().lastOutcome.outcome, 'rejected');
      assert.deepEqual(img.read('selection.json').pending, null);
    }
    const { img, to } = switching(t);
    writeFileSync(join(img.fake, 'stash', to.id, 'web/index.html'), 'tampered\n');
    const h = img.boot();
    assert.equal((await h.until('transition-rejected')).reason, 'release-tree-mismatch');
    assert.ok(h.events('release-rejected', { id: to.id, code: 'release-tree-mismatch' }).length);
    assert.equal(img.runs().filter(r => r.env.PF_BOOT_RELEASE === to.id).length, 0, 'a refused candidate never starts');
  });
  test('X4 write failure → rejected state-write-failed; X7 write failure → candidate keeps running, B7 completes', async t => {
    let { img, from } = switching(t, { toPlan: [['alive', 10], ['send', 'READY'], ['wait']] });
    let h = img.boot({ env: { PF_BOOT_TEST_FAIL_AT: 'before transition trial' } });
    assert.equal((await h.until('transition-rejected')).reason, 'state-write-failed');
    assert.ok(h.events('state-write-failed', { file: 'transition.json' }).length);
    await h.until('start', { id: from.id, mode: 'rollback' });
    assert.deepEqual(img.read('selection.json').pending, null);
    let to;
    ({ img, from, to } = switching(t, { toPlan: [['alive', 10], ['send', 'READY'], ['sleep', 100], ['exit', 1]] }));
    h = img.boot({ env: { PF_BOOT_TEST_FAIL_AT: 'before transition committed' } });
    await h.until('ready', { id: to.id });
    h.warp(15000);
    await h.until('state-write-failed', { file: 'transition.json' });
    assert.equal(img.read('transition.json').phase, 'trial');
    assert.deepEqual(img.read('selection.json').current, to, 'selection was written before the failure');
    await h.until('trial-commit');
    await h.until('start', { id: to.id, mode: 'normal' });
  });
  test('REASON from the rolled-back release lands in lastOutcome.notes', async t => {
    const { img, from } = switching(t, { toPlan: [['exit', 1]] });
    img.plan(from.version, [['cleanup'], ['alive', 10], ['send', 'REASON aihub-restore-required'], ['send', 'REASON Not-A-Code'], ['send', 'READY'], ['wait']], { mode: 'rollback' });
    const h = img.boot();
    await h.until('ready', { id: from.id }, 2);
    await waitFor(() => h.state().lastOutcome?.notes?.length);
    assert.deepEqual(h.state().lastOutcome.notes, ['aihub-restore-required']);
  });
  test('SIGTERM during a trial: rolled-back trial-interrupted on disk, nothing respawned, exit 0', async t => {
    const { img, from, to } = switching(t, { toPlan: [['alive', 10], ['send', 'READY'], ['wait']] });
    const h = img.boot();
    await h.until('ready', { id: to.id });
    const runs = img.runs().length;
    assert.deepEqual(await h.stop(), { code: 0, signal: null });
    assert.equal(img.read('transition.json').phase, 'rolled-back');
    assert.equal(img.read('transition.json').reason, 'trial-interrupted');
    assert.deepEqual(img.read('selection.json'), { current: from, previous: null, pending: null });
    assert.equal(img.runs().length, runs);
    assert.equal(h.state().state, 'stopped');
  });
});

describe('§I1.11 exit codes, §I1.15 crash loop and hold, §I1.14 fallback (Q1)', concurrent, () => {
  const running = (t, steps, { previous } = {}) => {
    const img = image(t);
    const cur = img.release(V(27));
    const prev = previous && img.release(previous);
    img.write('selection.json', { current: cur, previous: prev ?? null, pending: null });
    img.plan(cur.version, steps);
    return { img, cur, prev };
  };
  test('76 restarts the same release after 1 s without counting a crash', async t => {
    const { img, cur } = running(t, [['alive', 10], ['send', 'READY'], ['exit', 76]]);
    const h = img.boot();
    await h.until('exit', { id: cur.id, code: 76 });
    await delay(50);
    assert.equal(img.runs().length, 1);
    h.warp(1000);
    await h.until('start', { id: cur.id }, 2);
    assert.equal(h.events('crash').length, 0);
    assert.equal(h.state().crash, null);
  });
  test('unrequested 0, 75 without a transition, other codes and signals are crashes', async t => {
    for (const steps of [[['exit', 0]], [['exit', 75]], [['exit', 9]], [['kill', 'SIGKILL']]]) {
      const { img, cur } = running(t, [['alive', 10], ...steps]);
      const h = img.boot();
      const ev = await h.until('crash', { id: cur.id });
      assert.deepEqual([ev.n, ev.delay], ['1', '1000'], JSON.stringify(steps));
      assert.equal(h.state().crash.failures.length, 1);
    }
  });
  test('backoff 1, 2, 4, 8, 16, 32, 60, 60 s; failures more than 900 s apart are no crash loop', async t => {
    const { img, cur } = running(t, [['alive', 10], ['exit', 1]]);
    const h = img.boot();
    const delays = [];
    for (let n = 1; n <= 8; n++) {
      delays.push(Number((await h.until('crash', { id: cur.id, n })).delay));
      h.warp(1000000);
    }
    assert.deepEqual(delays, [1, 2, 4, 8, 16, 32, 60, 60].map(s => s * 1000));
    assert.equal(h.events('hold').length + h.events('fallback').length, 0);
    assert.equal(h.state().crash.failures.length, 5);
  });
  test('5 startup failures within 900 s: fallback to previous, committed as {current: previous, previous: null}', async t => {
    const { img, cur, prev } = running(t, [['alive', 10], ['exit', 1]], { previous: V(26) });
    const h = img.boot();
    for (let n = 1; n <= 4; n++) { await h.until('crash', { n }); h.warp(2 ** (n - 1) * 1000); }
    const ev = await h.until('fallback');
    assert.deepEqual([ev.from, ev.to], [cur.id, prev.id]);
    await h.until('ready', { id: prev.id });
    assert.equal(img.runs().at(-1).env.PF_BOOT_MODE, 'fallback');
    h.warp(15000);
    await h.until('trial-commit');
    assert.deepEqual(img.read('selection.json'), { current: prev, previous: null, pending: null });
    assert.equal(h.state().lastOutcome.outcome, 'fallback');
    assert.equal(h.state().crash, null);
  });
  test('a failed fallback goes back to current in rollback mode, then hold: retried every 300 s, never a second fallback', async t => {
    const { img, cur, prev } = running(t, [['cleanup'], ['alive', 10], ['exit', 1]], { previous: V(26) });
    img.plan(prev.version, [['alive', 10], ['exit', 2]]);
    const h = img.boot();
    for (let n = 1; n <= 4; n++) { await h.until('crash', { n }); h.warp(2 ** (n - 1) * 1000); }
    await h.until('trial-rollback', { reason: 'trial-exit' });
    await h.until('start', { id: cur.id, mode: 'rollback' });
    await h.until('hold', { reason: 'crash-loop' });
    await waitFor(() => h.state().state === 'hold');
    const starts = h.events('start').length;
    h.warp(299000);
    await delay(100);
    assert.equal(h.events('start').length, starts);
    h.warp(1000);
    await h.until('start', {}, starts + 1);
    assert.equal(h.events('fallback').length, 1);
    assert.equal(h.state().crash.fallbackTried, true);
  });
  test('the crash window slides and survives restarts (persisted failures)', async t => {
    for (const [ago, loop] of [[[800, 600, 400, 200], true], [[2000, 600, 400, 200], false]]) {
      const { img, cur } = running(t, [['alive', 10], ['exit', 1]]);
      const now = Date.now();
      img.write('boot-state.json', { schema: 1, abi: 1, lastOutcome: null,
        crash: { id: cur.id, failures: ago.map(s => new Date(now - s * 1000).toISOString()), fallbackTried: false } });
      const h = img.boot();
      await h.until('crash', { id: cur.id });
      if (loop) await h.until('hold', { reason: 'crash-loop' });
      else await delay(100);
      assert.equal(h.events('hold').length, loop ? 1 : 0, JSON.stringify(ago));
      assert.equal(h.state().crash.failures.length, 5);
    }
  });
  test('600 s of steady running clears crash and the backoff', async t => {
    const { img, cur } = running(t, [['alive', 10], ['send', 'READY'], ['wait']]);
    img.write('boot-state.json', { schema: 1, abi: 1, lastOutcome: null,
      crash: { id: cur.id, failures: [new Date().toISOString()], fallbackTried: true } });
    const h = img.boot();
    await h.until('ready');
    await h.walk(590000);
    assert.notEqual(h.state().crash, null);
    await h.walk(20000);
    await waitFor(() => h.state().crash === null, 'crash cleared');
  });
});

describe('§I1.10 process groups and stop', concurrent, () => {
  test('P kills the whole group, SIGKILL after 85 s; a setsid descendant survives', async t => {
    const img = image(t);
    const cur = img.release(V(27));
    img.write('selection.json', { current: cur, previous: null, pending: null });
    img.plan(cur.version, [['alive', 10], ['child', 'group'], ['child', 'setsid'], ['send', 'READY'], ['wait']], { onTerm: 'ignore' });
    const h = img.boot();
    await h.until('ready');
    const kids = await waitFor(() => jsonl(img.file('children.jsonl')).length === 2 && jsonl(img.file('children.jsonl')));
    const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
    h.proc.kill('SIGTERM');
    await waitFor(() => jsonl(img.file('signals.jsonl')).length);
    h.warp(84000);
    await delay(100);
    assert.equal(alive(img.runs()[0].pid), true, 'still in the grace period');
    h.warp(1000);
    assert.equal((await h.until('stop')).killed, '1');
    assert.deepEqual(await h.exited, { code: 0, signal: null });
    assert.equal(alive(kids.find(k => k.mode === 'group').pid), false);
    const setsid = kids.find(k => k.mode === 'setsid').pid;
    assert.equal(alive(setsid), true);
    process.kill(setsid, 'SIGKILL');
  });
  test('after a crash the leftover group members are killed before the restart', async t => {
    const img = image(t);
    const cur = img.release(V(27));
    img.write('selection.json', { current: cur, previous: null, pending: null });
    img.plan(cur.version, [['alive', 10], ['child', 'group'], ['sleep', 30], ['exit', 1]]);
    const h = img.boot();
    const kid = (await waitFor(() => jsonl(img.file('children.jsonl'))[0])).pid;
    const leader = (await waitFor(() => img.runs()[0])).pid;
    await waitFor(() => !existsSync(`/proc/${leader}`), 'leader exit');
    await waitFor(() => jsonl(img.file('child-signals.jsonl')).some(s => s.pid === kid), 'SIGTERM at the grandchild');
    assert.equal(existsSync(`/proc/${kid}`), true, 'the grandchild ignores SIGTERM: P waits');
    h.warp(85000);
    assert.equal((await h.until('stop')).killed, '1');
    await h.until('crash');
    assert.throws(() => process.kill(kid, 0), { code: 'ESRCH' });
  });
});

describe('§I1.9 fd-3 protocol', concurrent, () => {
  test('malformed lines are dropped and logged at most 10 times; READY counts once; lines may be split', async t => {
    const img = image(t);
    const cur = img.release(V(27));
    img.write('selection.json', { current: cur, previous: null, pending: null });
    const raw = s => ['raw', Buffer.from(s, 'latin1').toString('base64')];
    img.plan(cur.version, [['send', 'ALIVE'],
      raw(`${'A'.repeat(300)}`), raw('ZZZ\nREADY\r\n'), raw('ready\n'), raw('ALIVE  x\n'), raw('ALIVE \x01\n'), raw('FAIL\u00e9x\n'),
      ...Array.from({ length: 8 }, () => raw('bad line\n')), raw('RE'), ['sleep', 20], raw('ADY\n'), ['send', 'READY'],
      ['send', 'SOMETHING-NEW with-arg'], ['alive', 10], ['wait']]);
    const h = img.boot();
    await h.until('ready');
    await delay(100);
    assert.equal(h.events('ready').length, 1);
    assert.equal(h.events('line-invalid').length, 10);
    assert.equal(h.events('crash').length, 0, 'an unknown verb is ignored');
  });
  test('valid lines of any verb reset the watchdog, invalid lines do not', async t => {
    const img = image(t);
    const cur = img.release(V(27));
    const other = img.release(V(28));
    img.write('selection.json', { current: cur, previous: null, pending: null });
    img.plan(cur.version, [['send', 'READY'], ['stop-alive'], ['send', 'HELLO'], ['sleep', 1], ['send', 'HELLO'], ['wait']]);
    let h = img.boot();
    await h.until('ready');
    for (let i = 0; i < 3; i++) { h.warp(40000); await delay(30); }
    assert.equal(h.events('crash').length, 1, 'no keepalive after the second HELLO: watchdog');
    await h.stop();
    img.plan(cur.version, [['send', 'READY'], ['raw', Buffer.from('nope\n').toString('base64')], ['wait']]);
    void other;
    h = img.boot();
    await h.until('ready');
    h.warp(30000);
    await delay(50);
    assert.equal(h.events('crash').length, 0);
    h.warp(30000);
    await h.until('crash');
  });
});

describe('§I1.12 B7 recovery of a transition found at boot', concurrent, () => {
  const tr = (from, to, phase, extra = {}) => ({ schema: 1, id: randomUUID(), kind: 'upgrade', from, to, phase, reason: null,
    createdAt: '2026-12-03T01:00:00.000Z', updatedAt: '2026-12-03T01:00:00.000Z', trialStartedAt: null, payload: { keep: 1 }, future: 'x', ...extra });
  const setup = t => {
    const img = image(t);
    const from = img.release(V(27));
    const to = img.release(V(28));
    img.write('boot-state.json', { schema: 1, abi: 1, crash: null, lastOutcome: null });
    return { img, from, to };
  };
  test('committed → to normal; rolled-back → from rollback; trial with current=to → commit completed', async t => {
    for (const [phase, current, expect] of [['committed', 'to', ['to', 'normal']], ['rolled-back', 'from', ['from', 'rollback']],
      ['rejected', 'from', ['from', 'rollback']], ['trial', 'to', ['to', 'normal']]]) {
      const { img, from, to } = setup(t);
      const refs = { from, to };
      const transition = tr(from, to, phase);
      img.write('transition.json', transition);
      img.write('selection.json', { current: refs[current], previous: current === 'to' ? from : null, pending: null });
      const h = img.boot();
      await h.until('start', { id: refs[expect[0]].id, mode: expect[1] });
      await waitFor(() => img.runs().length);
      assert.equal(img.runs()[0].env.PF_BOOT_TRANSITION, transition.id, phase);
      if (phase === 'trial') {
        assert.equal(h.state().lastOutcome.outcome, 'upgraded');
        await waitFor(() => !img.exists('transition.json') || img.read('transition.json').phase === 'committed');
      }
      await waitFor(() => !img.exists('transition.json'), `${phase} cleanup`);
    }
  });
  test('trial with current=from → rolled back as trial-interrupted, payload and unknown fields kept', async t => {
    const { img, from, to } = setup(t);
    img.write('transition.json', tr(from, to, 'trial'));
    img.write('selection.json', { current: from, previous: null, pending: to });
    img.plan(from.version, [['alive', 10], ['send', 'READY'], ['wait']], { mode: 'rollback' });
    const h = img.boot();
    await h.until('trial-rollback', { reason: 'trial-interrupted' });
    await h.until('start', { id: from.id, mode: 'rollback' });
    const t2 = img.read('transition.json');
    assert.deepEqual([t2.phase, t2.payload, t2.future], ['rolled-back', { keep: 1 }, 'x']);
    assert.deepEqual(img.read('selection.json'), { current: from, previous: null, pending: null });
  });
  test('an inconsistent transition is moved to transition.stale.json and does not block the boot', async t => {
    const { img, from, to } = setup(t);
    const transition = tr(from, to, 'committed');
    img.write('transition.json', transition);
    img.write('selection.json', { current: from, previous: null, pending: null });
    const h = img.boot();
    await h.until('ready', { id: from.id });
    assert.ok(h.events('transition-stale', { id: transition.id }).length);
    assert.equal(img.read('transition.stale.json').id, transition.id);
    assert.equal(img.exists('transition.json'), false);
  });
});

describe('附录 H the staged release (staged.json, written by stage 1)', concurrent, () => {
  test('B9 keeps the release staged.json names and prunes every other unreferenced one; an unreadable staged.json names none', async t => {
    for (const [what, content, kept] of [['valid', null, true], ['not JSON', '{', false], ['another key', 'extra', false],
      ['not a uuid', 'bad-id', false]]) {
      const img = image(t);
      const cur = img.release(V(27));
      const staged = img.release(V(28));
      const stray = img.release(V(26));
      img.write('selection.json', { current: cur, previous: null, pending: null });
      const doc = content === 'extra' ? { ...staged, extra: 1 } : content === 'bad-id' ? { ...staged, id: 'x' } : staged;
      writeFileSync(join(img.c, 'staged.json'), content === '{' ? '{' : JSON.stringify(doc));
      const h = img.boot();
      await h.until('start', { id: cur.id });
      assert.equal(existsSync(join(img.c, 'releases', staged.id)), kept, what);
      assert.equal(existsSync(join(img.c, 'releases', stray.id)), false, what);
      assert.equal(existsSync(join(img.c, 'releases', cur.id)), true, what);
      await h.stop();
    }
  });
});

describe('§I1.18 subcommands', concurrent, () => {
  const volume = t => {
    const img = image(t);
    const cur = img.release(V(28));
    const prev = img.release(V(27));
    img.write('selection.json', { current: cur, previous: prev, pending: null });
    img.write('boot-state.json', { schema: 1, abi: 1, crash: null, lastOutcome: null, state: 'running' });
    return { img, cur, prev };
  };
  const snapshot = dir => readdirSync(dir, { recursive: true }).sort().map(n => `${n}:${statSync(join(dir, n)).mtimeMs}`);
  test('status offline: live false, state stopped, writes nothing; missing or invalid selection still exit 0', t => {
    const { img, cur } = volume(t);
    writeFileSync(join(img.c, 'supervisor.lock'), '');
    const before = snapshot(img.c);
    const r = img.run(['status']);
    assert.equal(r.status, 0);
    assert.deepEqual(Object.keys(r.json), ['abi', 'stage0', 'image', 'live', 'state', 'running', 'selection', 'transition', 'lastOutcome',
      'crash', 'install', 'error']);
    assert.deepEqual([r.json.stage0, r.json.image], [STAGE0, { version: IMAGE, level: LEVEL }]);
    assert.deepEqual([r.json.live, r.json.state, r.json.running, r.json.selection.current, r.json.error], [false, 'stopped', null, cur, null]);
    assert.deepEqual(snapshot(img.c), before);
    img.write('selection.json', '{"current":');
    assert.equal(img.run(['status']).json.error, 'selection-invalid');
    unlinkSync(join(img.c, 'selection.json'));
    const empty = img.run(['status']);
    assert.deepEqual([empty.status, empty.json.selection, empty.json.error], [0, null, null]);
    rmSync(img.state, { recursive: true });
    assert.equal(img.run(['status']).json.live, false);
  });
  test('a boot after a killed container clears the dead boot\'s running release first: status never reports it live and ready', async t => {
    const { img, cur } = volume(t);
    const dead = { ...cur, mode: 'normal', pid: 999999, since: '2026-12-03T01:00:00.000Z', ready: true,
      readyAt: '2026-12-03T01:00:01.000Z', transition: null };
    img.write('boot-state.json', { schema: 1, abi: 1, crash: null, lastOutcome: null, state: 'running', running: dead });
    img.plan(cur.version, [['alive', 10], ['send', 'READY'], ['wait']]);
    // Killed just before its second durable write: what is on disk is the first one.
    const h = img.boot({ env: { PF_BOOT_TEST_CRASH_AT: '2' } });
    assert.equal((await h.exited).signal, 'SIGKILL', h.stderr);
    assert.deepEqual([h.state().state, h.state().running], ['starting', null]);
  });
  test('self-check: the image alone (base.json and channel.json beside the binary)', t => {
    const img = image(t);
    const r = img.run(['self-check']);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.json, { status: 'ok', abi: 1, stage0: STAGE0, image: { version: IMAGE, level: LEVEL } });
    unlinkSync(join(img.bootstrap, 'channel.json'));
    const bad = img.run(['self-check']);
    assert.deepEqual([bad.status, bad.last], [4, 'image-invalid']);
  });
  test('unknown subcommands are execve’d to the target cli.mjs with argv untouched; exit code passes through', async t => {
    const { img, cur, prev } = volume(t);
    const r = img.run(['aihub', 'start', '--x'], { env: { FAKE_CLI_EXIT: '7' } });
    assert.deepEqual([r.status, r.stdout], [7, 'fake-cli\n']);
    let call = jsonl(img.file('cli.jsonl')).at(-1);
    const dir = join(img.c, 'releases', cur.id);
    assert.deepEqual([call.node, ...call.argv], [join(dir, 'runtime/bin/node'), process.execPath, join(dir, 'station/launcher/cli.mjs'), 'aihub', 'start', '--x']);
    assert.deepEqual([call.cwd, call.umask, call.env.PF_BOOT_MODE, call.env.PF_BOOT_RELEASE, call.env.PF_BOOT_FOSTER, call.env.PF_BOOT_FD],
      [dir, '0022', 'cli', cur.id, '0', undefined]);
    // While boot runs a trial candidate, the target is the running release.
    img.plan(cur.version, [['alive', 10], ['send', 'READY'], ['wait']]);
    img.write('selection.json', { current: prev, previous: null, pending: cur });
    img.write('transition.json', { schema: 1, id: randomUUID(), kind: 'upgrade', from: prev, to: cur, phase: 'requested', reason: null,
      createdAt: 'x', updatedAt: 'x', trialStartedAt: null, payload: {} });
    const h = img.boot();
    await h.until('ready', { id: cur.id });
    img.write('selection.json', { current: prev, previous: null, pending: cur });
    img.run(['check']);
    call = jsonl(img.file('cli.jsonl')).at(-1);
    assert.deepEqual([call.argv.slice(2), call.env.PF_BOOT_RELEASE, call.env.PF_BOOT_TRANSITION], [['check'], cur.id, img.read('transition.json').id]);
    await h.stop();
    // A target failing light verification is exit 4 with its code; no selection (an empty volume) exit 4 no-release.
    writeFileSync(join(img.c, 'releases', prev.id, '.release.json'), '{}');
    assert.deepEqual([img.run(['check']).status, img.run(['check']).last], [4, 'release-manifest-invalid']);
    unlinkSync(join(img.c, 'selection.json'));
    for (const args of [['check'], ['run-pf', 'version']]) assert.deepEqual([img.run(args).status, img.run(args).last], [4, 'no-release']);
  });
  test('run-pf execs the target bin/pf without PF_STATION_PASSWORD, with umask 022', t => {
    const { img } = volume(t);
    const r = img.run(['run-pf', '--json', 'version']);
    assert.deepEqual([r.status, r.stdout], [0, 'fake-pf --json version password=unset\n']);
    assert.deepEqual(img.run(['run-pf', 'umask']).stdout, '0022\nfake-pf umask password=unset\n');
  });
  // 附录 D2: `pf aihub …` hands over to station/aihub/aihub by execve. run-pf's execve runs bin/pf as any executable:
  // one pid through run-pf → bin/pf → the AIHub, the AIHub's argv is what followed "aihub", PF_STATION_PASSWORD is gone.
  test('附录 D2: run-pf runs bin/pf, which hands `pf aihub` to station/aihub/aihub in the same process', t => {
    const { img, prev } = volume(t);
    const pf = `#!${process.execPath}\nconst { dirname, join } = require('node:path');\nconst args = process.argv.slice(2);\n`
      + "if (args[0] === 'aihub') { const bin = join(dirname(dirname(process.argv[1])), 'station/aihub/aihub'); process.execve(bin, [bin, ...args.slice(1)], process.env); }\n"
      + "process.stdout.write('js-pf ' + process.pid + ' ' + args.join(' ') + '\\n');\n";
    const aihub = '#!/bin/sh\nprintf "aihub %s %s password=%s\\n" "$$" "$*" "${PF_STATION_PASSWORD-unset}"\n';
    const cur = img.release(V(29), { tree: { files: { 'bin/pf': [pf, 0o700], 'station/aihub/aihub': [aihub, 0o700] } } });
    img.write('selection.json', { current: cur, previous: prev, pending: null });
    for (const [args, want] of [[['--json', 'version'], pid => `js-pf ${pid} --json version\n`],
      [['aihub', 'migrate', '--data-dir', '/x', '--check'], pid => `aihub ${pid} migrate --data-dir /x --check password=unset\n`]]) {
      const r = spawnSync(img.bootloader, ['run-pf', ...args], { env: img.env, encoding: 'utf8', timeout: 60000 });
      assert.deepEqual([r.status, r.stdout], [0, want(r.pid)], r.stderr);
    }
  });
  // Only root can switch to another user (the image runs the tests as `node` too, MIMG).
  test('offline revert: settle runs to completion, pointer flips, output JSON, state stopped', t => {
    const { img, cur, prev } = volume(t);
    const r = img.run(['revert', '--expect-current', cur.id, '--to', prev.id]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.json, { status: 'reverted', mode: 'offline', reason: null, current: prev });
    const [settle] = jsonl(img.file('settle.jsonl'));
    const dir = join(img.c, 'releases', prev.id);
    assert.equal(settle.node, join(dir, 'runtime/bin/node'), 'the target\'s own Node');
    assert.deepEqual([settle.argv[1], settle.cwd, settle.fd0, settle.pgid, settle.umask, settle.env.PF_BOOT_MODE, settle.env.PF_BOOT_FD],
      [join(dir, 'station/launcher/settle.mjs'), dir, '/dev/null', settle.pid, '0022', 'settle', undefined]);
    assert.doesNotMatch(String(settle.fd3), /^socket:/, 'settle has no fd 3 channel');
    assert.deepEqual(img.read('selection.json'), { current: prev, previous: null, pending: null });
    assert.equal(img.exists('transition.json'), false);
    const state = img.read('boot-state.json');
    assert.deepEqual([state.state, state.lastOutcome.outcome, state.lastOutcome.kind], ['stopped', 'reverted', 'revert']);
  });
  test('offline revert failure or timeout: exit 5 failed, rolled-back settle-failed, next boot rolls back', async t => {
    for (const plan of [{ exit: 1 }, { hang: true }]) {
      const { img, cur, prev } = volume(t);
      writeFileSync(img.file(`settle-${prev.version}.json`), JSON.stringify(plan));
      const r = img.run(['revert', '--expect-current', cur.id, '--to', prev.id], { env: { PF_BOOT_TEST_SCALE: '0.001' } });
      assert.equal(r.status, 5, r.stderr);
      assert.deepEqual(r.json, { status: 'failed', mode: 'offline', reason: 'revert-settle-failed', current: cur });
      assert.equal(r.last, 'revert-settle-failed');
      assert.deepEqual(img.read('selection.json'), { current: cur, previous: prev, pending: null });
      assert.deepEqual([img.read('transition.json').phase, img.read('transition.json').reason], ['rolled-back', 'settle-failed']);
      const h = img.boot();
      await h.until('start', { id: cur.id, mode: 'rollback' });
      await waitFor(() => !img.exists('transition.json'));
      await h.stop();
    }
  });
  test('offline revert refusals change nothing (exit 3)', t => {
    const { img, cur, prev } = volume(t);
    const cases = [
      [['--expect-current', prev.id, '--to', prev.id], 'revert-expect-mismatch'],
      [['--expect-current', cur.id, '--to', cur.id], 'revert-target-invalid'],
    ];
    for (const [args, reason] of cases) {
      const before = readFileSync(join(img.c, 'selection.json'), 'utf8');
      const r = img.run(['revert', ...args]);
      assert.deepEqual([r.status, r.last, r.json], [3, reason, { status: 'refused', mode: 'offline', reason, current: cur }]);
      assert.equal(readFileSync(join(img.c, 'selection.json'), 'utf8'), before);
    }
    img.write('transition.json', { schema: 1, id: randomUUID(), kind: 'upgrade', from: cur, to: prev, phase: 'committed', reason: null,
      createdAt: 'x', updatedAt: 'x', trialStartedAt: null, payload: {} });
    img.write('selection.json', { current: prev, previous: cur, pending: null });
    assert.equal(img.run(['revert', '--expect-current', prev.id, '--to', cur.id]).last, 'revert-busy');
    unlinkSync(join(img.c, 'transition.json'));
    img.write('selection.json', { current: prev, previous: null, pending: null });
    assert.equal(img.run(['revert', '--expect-current', prev.id, '--to', cur.id]).last, 'revert-no-previous');
    const none = image(t);
    rmSync(none.c, { recursive: true });
    assert.deepEqual(none.run(['revert', '--expect-current', cur.id, '--to', prev.id]).json.status, 'refused');
  });
  test('online revert (lock held) is forwarded to the running cli.mjs; online and offline answers have one shape', async t => {
    const { img, cur, prev } = volume(t);
    const h = img.boot();
    await h.until('ready');
    const args = ['revert', '--expect-current', cur.id, '--to', prev.id];
    const online = img.run(args, { env: { FAKE_REVERT_VERSION: prev.version } });
    assert.equal(online.status, 0);
    assert.deepEqual(jsonl(img.file('cli.jsonl')).at(-1).argv.slice(2), args);
    await h.stop();
    const offline = img.run(args);
    assert.deepEqual(Object.keys(online.json), Object.keys(offline.json));
    assert.deepEqual({ ...online.json, mode: 'offline' }, offline.json);
  });
});

describe('§I1.19 logging, §I1.21 write order', concurrent, () => {
  const codes = new Set(['boot-start', 'image-invalid', 'lock-held',
    'release-install', 'install-failed',
    'release-verified', 'release-rejected', 'boot-state-invalid', 'selection-invalid', 'transition-stale', 'pending-cleared', 'prune',
    'start', 'ready', 'line-invalid', 'exit', 'stop', 'switch', 'trial-commit', 'trial-rollback', 'transition-rejected', 'crash',
    'fallback', 'hold', 'state-write-failed', 'revert-offline', 'settle-exit', 'shutdown',
    'stage0-internal', 'reason', 'exec-failed']);
  test('every line is "<time> bootloader <code> k=v…" with known codes, mirrored into boot.log; boot.log rotates at 1 MiB', async t => {
    const { img } = switching(t, { previous: V(20) });
    writeFileSync(join(img.c, 'boot.log'), Buffer.alloc(1 << 20, 0x41));
    const trace = img.file('trace');
    const h = img.boot({ env: { PF_BOOT_TEST_TRACE: trace } });
    await h.until('ready', {}, 2);
    h.warp(15000);
    await h.until('trial-commit');
    await h.stop();
    const out = h.stderr.split('\n').filter(Boolean);
    for (const line of out) assert.match(line, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z bootloader [a-z-]+( [a-z]+=[A-Za-z0-9._:/+-]+)*$/);
    for (const e of events(h.stderr)) assert.ok(codes.has(e.event), e.event);
    assert.equal(statSync(join(img.c, 'boot.log.1')).size, 1 << 20);
    assert.equal(readFileSync(join(img.c, 'boot.log'), 'utf8'), `${out.join('\n')}\n`);
    // Every W: fsync(temp) → rename → fsync(<c>); flow order of §I1.21.
    const ops = readFileSync(trace, 'utf8').split('\n').filter(l => l && !l.startsWith('step'));
    ops.forEach((op, i) => {
      if (op.startsWith('rename')) {
        assert.match(ops[i - 1], /^fsync .*\/\.[a-z-]+-[0-9a-f-]{36}$/, `fsync before ${op}`);
        assert.equal(ops[i + 1], `fsync ${img.c}`, `fsync dir after ${op}`);
      }
    });
    const flow = readFileSync(trace, 'utf8').split('\n').filter(l => /^step \d+ after (selection|transition)/.test(l))
      .map(l => l.split(' ').slice(3).join(' ').trim());
    assert.deepEqual(flow, ['selection', 'transition trial', 'selection', 'transition committed']);
  });
  test('first-boot order: release rename + fsync(releases) → selection → boot-state', async t => {
    const img = image(t);
    (await img.serve()).publish(V(28));
    const trace = img.file('trace');
    const h = img.boot({ env: { PF_BOOT_TEST_TRACE: trace } });
    await h.until('ready');
    const text = readFileSync(trace, 'utf8');
    const i = text.indexOf(`fsync ${join(img.c, 'releases')}\n`);
    const s = text.indexOf(' after selection', i);
    assert.ok(i > 0 && /step \d+ after install\n/.test(text.slice(i, s)) && s < text.indexOf(' after boot-state', s), text);
  });
});

describe('附录 A5–A7 (MS1 P1–P3, clarifications of the current behaviour)', concurrent, () => {
  test('附录 B8: PF_*TEST* variables never reach stage 1 (resident, settle, forwarded, run-pf); PF_LAUNCHER_TEST_BOOTSTRAP only as the image\'s own directory', async t => {
    const img = image(t);
    const cur = img.release(V(28));
    const prev = img.release(V(27));
    img.write('selection.json', { current: cur, previous: prev, pending: null });
    const knobs = { PF_LAUNCHER_TEST_BOOTSTRAP: '/tmp/another-trust-anchor', PF_INSTALL_TEST_GATE: '1 1 1', PF_TEST_TAILSCALE_DIR: '/x' };
    const h = img.boot({ env: knobs });
    await h.until('ready');
    const leaked = env => Object.keys(env).filter(k => /TEST/.test(k));
    assert.deepEqual(leaked(img.runs().at(-1).env), []);
    await h.stop();
    img.run(['check'], { env: knobs });
    assert.deepEqual(leaked(jsonl(img.file('cli.jsonl')).at(-1).env), []);
    const pf = img.run(['run-pf', 'env'], { env: knobs });
    assert.doesNotMatch(pf.stdout, /TEST/);
    assert.equal(img.run(['revert', '--expect-current', cur.id, '--to', prev.id], { env: knobs }).status, 0);
    assert.deepEqual(leaked(jsonl(img.file('settle.jsonl')).at(-1).env), []);
    // The test harnesses' own image directory (launcher/test) is the one value that may pass: it names no other anchor.
    img.run(['check'], { env: { PF_LAUNCHER_TEST_BOOTSTRAP: img.bootstrap } });
    assert.deepEqual(jsonl(img.file('cli.jsonl')).at(-1).env.PF_LAUNCHER_TEST_BOOTSTRAP, img.bootstrap);
  });
  test('A5: PF_BOOT_TEST_SCALE never reaches stage 1, resident or forwarded (inherited PF_BOOT_* are dropped)', async t => {
    const img = image(t);
    (await img.serve()).publish(V(28));
    const h = img.boot({ scale: 0.5 });
    await h.until('ready');
    const run = img.runs().at(-1);
    assert.deepEqual([run.env.PF_BOOT_TEST_SCALE, run.env.PF_BOOT_ABI], [undefined, '1']);
    img.run(['check'], { env: { PF_BOOT_TEST_SCALE: '0.5' } });
    assert.equal(jsonl(img.file('cli.jsonl')).at(-1).env.PF_BOOT_TEST_SCALE, undefined);
    await h.stop();
  });
  test('A6: release-verified precedes a non-trial start only; a trial candidate checked at the switch (X4) logs none', async t => {
    const { img, from, to } = switching(t);
    const h = img.boot();
    await h.until('ready', { id: to.id });
    assert.ok(h.events('release-verified', { id: from.id }).length >= 1, h.stderr);
    assert.deepEqual(h.events('release-verified', { id: to.id }), []);
    assert.equal(h.events('start', { id: to.id, mode: 'trial' }).length, 1);
    await h.stop();
  });
  test('A7: during a trial `check` is forwarded to the candidate, which stage 1 then reports as current', async t => {
    const { img, to } = switching(t);
    const h = img.boot();
    await h.until('ready', { id: to.id });
    const tr = img.read('transition.json');
    img.run(['check']);
    const call = jsonl(img.file('cli.jsonl')).at(-1);
    assert.deepEqual([call.argv.at(-1), call.env.PF_BOOT_RELEASE, call.env.PF_BOOT_VERSION, call.env.PF_BOOT_TRANSITION, call.cwd],
      ['check', to.id, to.version, tr.id, join(img.c, 'releases', to.id)]);
    await h.stop();
  });
});
