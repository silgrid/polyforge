// carries: v0.3.0/workstation/boot/bootloader.mjs (CONTRACT.md §I1, §I2) and its fake stage 1 under test/fixtures/.
// Hermetic: temporary image + state volume per test, no network. Long durations are moved with the warp clock
// (PF_BOOT_TEST_WARP_FD), never slept. Power-loss matrix: bootloader.powerloss.test.mjs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync,
  unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { newer, releaseTrees, treeDigest, treeManifest, verifyRelease } from './bootloader.mjs';
import { KEY_ID, NODE_ARGS, PLATFORM, SEED, copyTree, delay, events, holdLock, image, jsonl, randomUUID, sign, waitFor,
  writeTree } from './test/harness.mjs';
import { TEST_PUBLIC_KEY_PEM, materialize } from './test/vectors/make-vectors.mjs';

const vectors = JSON.parse(readFileSync(new URL('./test/vectors/vectors.json', import.meta.url), 'utf8'));
const ctx = { channel: 'test', keyId: KEY_ID, key: createPublicKey(TEST_PUBLIC_KEY_PEM), level: 1, platform: PLATFORM, version: SEED };
const V = n => `0.3.0-dev.${n}`;
const code = fn => { try { fn(); } catch (error) { return error.code; } return 'ok'; };
const tmp = t => { const dir = mkdtempSync(join(tmpdir(), 'pf-boot-unit-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const concurrent = { concurrency: 8 };

/** current=V(27) running; on start it requests KIND to TO (default V(28)) and exits 75. */
function switching(t, { kind = 'upgrade', toPlan, toVersion = V(28), previous } = {}) {
  const img = image(t);
  const from = img.release(V(27));
  const to = img.release(toVersion, { stash: true });
  const prev = previous && img.release(previous);
  img.write('selection.json', { current: from, previous: prev ?? null, pending: null });
  img.plan(from.version, [['cleanup'], ['alive', 10], ['send', 'READY'], ['request', { kind, to: toVersion }], ['wait']]);
  if (toPlan) img.plan(to.version, toPlan, { mode: { upgrade: 'trial', revert: 'revert' }[kind] ?? 'trial' });
  return { img, from, to, prev };
}

describe('§I2.5 test vectors and versions', concurrent, () => {
  test('every tree vector gives the same manifest and tree', t => {
    for (const vector of vectors.tree) {
      const dir = tmp(t);
      materialize(dir, vector.entries);
      assert.equal(treeManifest(dir, vector.root).toString('utf8'), vector.manifest, vector.name);
      assert.equal(treeDigest(dir, vector.root), vector.tree, vector.name);
    }
  });
  test('every tree error vector is release-layout-invalid', t => {
    for (const vector of vectors.treeErrors) {
      const dir = tmp(t);
      materialize(dir, vector.entries);
      assert.equal(code(() => treeDigest(dir, vector.root)), 'release-layout-invalid', vector.name);
    }
  });
  test('the release vector verifies with its key; release error vectors are release-layout-invalid', t => {
    const dir = tmp(t);
    materialize(dir, vectors.release.entries);
    writeFileSync(join(dir, '.release.json'), vectors.release.releaseJson);
    const vctx = { channel: 'test', keyId: vectors.release.keyId, key: createPublicKey(vectors.release.publicKeyPem), level: 1, platform: 'linux/amd64' };
    assert.deepEqual(releaseTrees(dir), vectors.release.trees);
    assert.deepEqual(verifyRelease(vctx, dir, '0.3.0-test.1').trees, vectors.release.trees);
    assert.equal(code(() => verifyRelease({ ...vctx, platform: 'linux/riscv' }, dir, '0.3.0-test.1')), 'release-manifest-invalid');
    for (const vector of vectors.releaseErrors) {
      const bad = tmp(t);
      materialize(bad, vector.entries);
      assert.equal(code(() => releaseTrees(bad)), 'release-layout-invalid', vector.name);
    }
  });
  test('version order is semver precedence (runtime.test.mjs vectors)', () => {
    assert.equal(newer('0.3.0-dev.10', '0.3.0-dev.2'), true);
    assert.equal(newer('0.3.0', '0.3.0-dev.99'), true);
    assert.equal(newer('v0.3.0+build.2', '0.3.0+build.1'), false);
    assert.equal(newer('0.3.0-dev.3', '0.3.0'), false);
    assert.equal(newer('0.3.0-dev.26', '0.3.0-dev.26'), false);
  });
});

describe('§I1.7 release verification', concurrent, () => {
  const release = (t, version = V(30), { tree, mutate, signed = true, key, name } = {}) => {
    const dir = join(tmp(t), randomUUID());
    writeTree(dir, tree);
    if (signed) sign(dir, version, { mutate, key, name });
    return dir;
  };
  test('a signed release passes; every defect has its code', t => {
    assert.equal(code(() => verifyRelease(ctx, release(t), V(30))), 'ok');
    const other = generateKeyPairSync('ed25519').privateKey;
    const cases = {
      'release-missing': [join(tmp(t), 'nope')],
      'release-signature-invalid': [
        release(t, V(30), { key: other, name: 'test' }),                      // other key
        release(t, V(30), { key: other, name: 'dev' }),                       // other key id
        (() => { const d = release(t); const doc = JSON.parse(readFileSync(join(d, '.release.json')));
          doc.envelope.signature = Buffer.alloc(64, 1).toString('base64'); writeFileSync(join(d, '.release.json'), JSON.stringify(doc)); return d; })(),
        (() => { const d = release(t); const doc = JSON.parse(readFileSync(join(d, '.release.json')));
          doc.envelope.payload = Buffer.from(Buffer.from(doc.envelope.payload, 'base64').toString().replace('"bundle"', '"bundlf"')).toString('base64');
          writeFileSync(join(d, '.release.json'), JSON.stringify(doc)); return d; })(),
      ],
      'release-manifest-invalid': [
        release(t, V(30), { mutate: p => { p.channel = 'dev'; } }),
        release(t, V(30), { mutate: p => { p.platform = 'linux/s390x'; } }),
        release(t, V(31)),                                                     // version differs from R
        release(t, V(30), { mutate: p => { p.components.pop(); } }),
        release(t, V(30), { mutate: p => { p.schema = 1; } }),
        release(t, V(30), { mutate: p => { p.kind = 'installer'; } }),
        release(t, V(30), { mutate: p => { delete p.components[0].tree; } }),
        (() => { const d = release(t); const doc = JSON.parse(readFileSync(join(d, '.release.json')));
          writeFileSync(join(d, '.release.json'), JSON.stringify({ ...doc, extra: 1 })); return d; })(),
      ],
      'base-too-old': [release(t, V(30), { mutate: p => { p.requires.base = 2; } })],
      'release-tree-mismatch': [
        (() => { const d = release(t); writeFileSync(join(d, 'web/index.html'), 'changed\n'); return d; })(),
        (() => { const d = release(t); writeFileSync(join(d, 'station/extra.js'), ''); return d; })(),
        (() => { const d = release(t); unlinkSync(join(d, 'workflows/README.md')); return d; })(),
        (() => { const d = release(t); chmodSync(join(d, 'web/index.html'), 0o700); return d; })(),
      ],
      'release-layout-invalid': [
        (() => { const d = release(t); symlinkSync('index.html', join(d, 'web/link')); return d; })(),
        (() => { const d = release(t); writeFileSync(join(d, 'extra'), ''); return d; })(),
        release(t, V(30), { tree: { omit: ['settle.mjs'] } }),
      ],
      'release-unsigned': [release(t, V(30), { signed: false })],
    };
    for (const [expected, dirs] of Object.entries(cases)) {
      dirs.forEach((dir, i) => assert.equal(code(() => verifyRelease(ctx, dir, dir.endsWith('nope') ? V(30) : V(30))), expected, `${expected} #${i}`));
    }
    const link = join(tmp(t), 'link');
    symlinkSync(release(t), link);
    assert.equal(code(() => verifyRelease(ctx, link, V(30))), 'release-missing');
  });
  test('Q6: an unsigned release runs only when its id is on the legacy list and bin/pf is a non-empty file', t => {
    const dir = release(t, V(25), { signed: false });
    const id = dir.split('/').at(-1);
    assert.equal(code(() => verifyRelease(ctx, dir, V(25), { id })), 'release-unsigned');
    assert.equal(code(() => verifyRelease(ctx, dir, V(25), { id, legacy: [randomUUID()] })), 'release-unsigned');
    assert.deepEqual(verifyRelease(ctx, dir, V(25), { id, legacy: [id] }), { legacy: true });
    writeFileSync(join(dir, 'bin/pf'), '');
    assert.equal(code(() => verifyRelease(ctx, dir, V(25), { id, legacy: [id] })), 'release-unsigned');
  });
  test('light verification skips the tree digests but not the signature or launcher files', t => {
    const dir = release(t);
    writeFileSync(join(dir, 'web/index.html'), 'changed\n');
    assert.equal(code(() => verifyRelease(ctx, dir, V(30), { full: false })), 'ok');
    unlinkSync(join(dir, 'station/launcher/cli.mjs'));
    assert.equal(code(() => verifyRelease(ctx, dir, V(30), { full: false })), 'release-layout-invalid');
  });
});

describe('§I1.1 image check, §I1.18 usage', concurrent, () => {
  test('a bad base.json or channel.json is image-invalid (exit 4) for every subcommand', t => {
    const bad = [
      { base: { level: 0, version: SEED, platform: PLATFORM } },
      { base: { level: 1, version: SEED, platform: 'linux/s390x' } },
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
  test('usage errors exit 2; boot without the lock exits 3 lock-not-held', t => {
    const img = image(t);
    for (const args of [[], ['supervise'], ['boot', 'x'], ['status', '--json'], ['self-check', 'x'], ['revert'], ['revert', '--to', randomUUID()],
      ['revert', '--expect-current', 'x', '--to', randomUUID()]]) {
      const r = img.run(args);
      assert.equal(r.status, 2, args.join(' '));
      assert.equal(r.last, 'usage');
    }
    const r = img.run(['boot']);
    assert.equal(r.status, 3);
    assert.equal(r.last, 'lock-not-held');
    assert.equal(img.exists('selection.json'), false);
  });
});

describe('§I1.8 starting stage 1, §I1.16.1 first boot', concurrent, () => {
  test('first boot installs the seed and starts it with the exact argv, cwd, fds, process group and env', async t => {
    const img = image(t);
    img.env.PF_BOOT_LEFTOVER = 'x';
    const h = img.boot();
    await h.until('ready');
    const sel = img.read('selection.json');
    assert.deepEqual(Object.keys(sel), ['current', 'previous', 'pending']);
    assert.equal(sel.current.version, SEED);
    assert.deepEqual([sel.previous, sel.pending], [null, null]);
    const dir = join(img.c, 'releases', sel.current.id);
    assert.equal(readFileSync(join(dir, '.release.json'), 'utf8'), readFileSync(join(img.bootstrap, 'seed/.release.json'), 'utf8'));
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(statSync(join(dir, 'bin/pf')).mode & 0o777, 0o700);
    assert.equal(statSync(join(dir, 'web/index.html')).mode & 0o777, 0o600);
    const [run] = img.runs();
    assert.deepEqual([run.argv[0], ...run.execArgv, run.argv[1]], [process.execPath, ...NODE_ARGS, join(dir, 'station/launcher/supervise.mjs')]);
    assert.equal(run.cwd, dir);
    assert.equal(run.fd0, '/dev/null');
    assert.equal(run.fd3socket, true);
    assert.equal(run.pgid, run.pid);
    assert.equal(run.sid, run.pid);
    assert.deepEqual(run.env, { PF_STATION_PASSWORD: 'secret-pw', PF_BOOT_ABI: '1', PF_STATION_LAUNCHER: 'm1', PF_BOOT_MODE: 'normal',
      PF_BOOT_RELEASE: sel.current.id, PF_BOOT_RELEASE_DIR: dir, PF_BOOT_VERSION: SEED, PF_BOOT_FOSTER: '0', PF_BOOT_TRANSITION: '',
      PF_BOOT_BASE_LEVEL: '1', PF_BOOT_IMAGE_VERSION: SEED, PF_BOOT_STATE_DIR: img.c, PF_BOOT_FD: '3' });
    const state = h.state();
    assert.deepEqual([state.legacy, state.seedCandidate, state.state, state.running.ready], [[], null, 'running', true]);
    assert.deepEqual(state.image, { version: SEED, level: 1, seed: SEED });
    assert.deepEqual(await h.stop(), { code: 0, signal: null });
    assert.equal(h.state().state, 'stopped');
    assert.equal(h.state().running, null);
  });
  test('a tampered seed on a new volume: exit 4 seed-invalid, nothing selected', t => {
    const img = image(t);
    writeFileSync(join(img.bootstrap, 'seed/web/index.html'), 'tampered\n');
    img.unlock = holdLock(join(img.c, 'supervisor.lock'));
    const r = img.run(['boot']);
    assert.equal(r.status, 4);
    assert.equal(r.last, 'seed-invalid');
    assert.match(r.stderr, /bootloader seed-invalid code=release-tree-mismatch/);
    assert.equal(img.exists('selection.json'), false);
  });
});

describe('§I1.17 taking over a dev.22–25 volume (Q6)', concurrent, () => {
  test('first M boot trusts the unsigned releases present then, fosters them, clears a stale pending', async t => {
    const img = image(t);
    const cur = img.release(V(25), { signed: false });
    const prev = img.release(V(24), { signed: false });
    const pend = img.release(V(26), { signed: false, name: 'pending' });
    img.write('selection.json', { current: cur, previous: prev, pending: pend });
    const h = img.boot();
    await h.until('ready');
    assert.equal(h.events('legacy-adopted')[0].n, '3');
    assert.ok(h.events('pending-cleared', { id: pend.id }).length);
    assert.deepEqual(img.read('selection.json'), { current: cur, previous: prev, pending: null });
    assert.deepEqual(h.state().legacy.sort(), [cur.id, prev.id].sort(), 'the pruned pending left the list');
    assert.equal(existsSync(join(img.c, 'releases', pend.id)), false);
    const [run] = img.runs();
    assert.equal(run.argv[1], join(img.bootstrap, 'seed/station/launcher/supervise.mjs'));
    assert.equal(run.cwd, join(img.c, 'releases', cur.id));
    assert.deepEqual([run.env.PF_BOOT_FOSTER, run.env.PF_BOOT_RELEASE, run.env.PF_BOOT_RELEASE_DIR],
      ['1', cur.id, join(img.c, 'releases', cur.id)]);
    assert.equal(h.events('start')[0].foster, '1');
  });
  test('an unsigned release that appears after the first M boot is refused (release-unsigned) and the list never grows', async t => {
    const img = image(t);
    const cur = img.release(V(27));
    img.write('selection.json', { current: cur, previous: null, pending: null });
    let h = img.boot();
    await h.until('ready');
    await h.stop();
    const late = img.release(V(28), { signed: false });
    img.write('selection.json', { current: late, previous: null, pending: null });
    h = img.boot();
    await h.until('release-rejected', { id: late.id, code: 'release-unsigned' });
    await h.until('hold', { reason: 'release-rejected' });
    assert.deepEqual(h.state().legacy, []);
    assert.equal(h.state().state, 'hold');
    assert.equal(img.runs().length, 1);
  });
  test('an unsigned release byte-equal to the seed gets the seed .release.json (release-adopted)', async t => {
    const img = image(t);
    const id = randomUUID();
    copyTree(join(img.bootstrap, 'seed'), join(img.c, 'releases', id));
    unlinkSync(join(img.c, 'releases', id, '.release.json'));
    const cur = { version: SEED, id };
    img.write('selection.json', { current: cur, previous: null, pending: null });
    const h = img.boot();
    await h.until('ready');
    assert.ok(h.events('release-adopted', { id, version: SEED }).length);
    assert.deepEqual(h.state().legacy, []);
    assert.equal(readFileSync(join(img.c, 'releases', id, '.release.json'), 'utf8'), readFileSync(join(img.bootstrap, 'seed/.release.json'), 'utf8'));
    assert.equal(img.runs()[0].env.PF_BOOT_FOSTER, '0');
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
      img.write('boot-state.json', { schema: 1, abi: 1, legacy: [], seedCandidate: null, seedRejected: [], lastOutcome: null,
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
    img.write('boot-state.json', { schema: 1, abi: 1, legacy: [], seedCandidate: null, seedRejected: [], lastOutcome: null,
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
    await delay(50);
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
    img.write('boot-state.json', { schema: 1, abi: 1, legacy: [], seedCandidate: null, seedRejected: [], crash: null, lastOutcome: null });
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

describe('§I1.16.2 seed offer (Q5)', concurrent, () => {
  const offered = t => {
    const img = image(t);
    const cur = img.release(V(25));
    img.write('selection.json', { current: cur, previous: null, pending: null });
    img.plan(cur.version, [['cleanup'], ['alive', 10], ['send', 'READY'], ['request', { kind: 'seed', to: '$seed' }], ['wait']]);
    return { img, cur };
  };
  test('a newer seed is installed as seedCandidate, offered, tried and committed', async t => {
    const { img, cur } = offered(t);
    const h = img.boot();
    const offer = await h.until('seed-offer');
    const run = await waitFor(() => img.runs()[0]);
    assert.deepEqual([run.env.PF_BOOT_SEED_RELEASE, run.env.PF_BOOT_SEED_VERSION], [offer.id, SEED]);
    await h.until('ready', { id: offer.id });
    h.warp(15000);
    await h.until('trial-commit');
    assert.deepEqual(img.read('selection.json'), { current: { version: SEED, id: offer.id }, previous: cur, pending: null });
    assert.deepEqual([h.state().seedCandidate, h.state().lastOutcome.kind, h.state().lastOutcome.outcome], [null, 'seed', 'upgraded']);
  });
  test('a failed seed trial: seedRejected, never offered again by this image', async t => {
    const { img, cur } = offered(t);
    img.plan(SEED, [['alive', 10], ['exit', 1]], { mode: 'trial' });
    let h = img.boot();
    await h.until('trial-rollback');
    await h.until('seed-rejected', { version: SEED });
    await h.until('start', { id: cur.id, mode: 'rollback' });
    assert.deepEqual([h.state().seedRejected, h.state().seedCandidate], [[SEED], null]);
    await waitFor(() => !img.exists('transition.json'));
    await h.stop();
    h = img.boot();
    await h.until('ready');
    assert.equal(h.events('seed-offer').length, 0);
    assert.equal(img.runs().at(-1).env.PF_BOOT_SEED_RELEASE, undefined);
  });
  test('a declined offer keeps the candidate for the next boot (no second install)', async t => {
    const { img, cur } = offered(t);
    img.plan(cur.version, [['alive', 10], ['send', 'READY'], ['wait']]);
    let h = img.boot();
    const first = await h.until('seed-offer');
    await h.until('ready');
    await h.stop();
    h = img.boot();
    assert.equal((await h.until('seed-offer')).id, first.id);
    assert.equal(h.events('seed-install').length, 0);
  });
  test('a seed transition to anything but the candidate is rejected seed-mismatch', async t => {
    const { img, cur } = offered(t);
    img.release(V(27), { name: 'other' });
    img.plan(cur.version, [['cleanup'], ['alive', 10], ['send', 'READY'], ['request', { kind: 'seed', to: 'other' }], ['wait']]);
    const h = img.boot();
    assert.equal((await h.until('transition-rejected')).reason, 'seed-mismatch');
    assert.deepEqual(h.state().seedRejected, [SEED]);
  });
});

describe('§I1.18 subcommands', concurrent, () => {
  const volume = t => {
    const img = image(t);
    const cur = img.release(V(28));
    const prev = img.release(V(27));
    img.write('selection.json', { current: cur, previous: prev, pending: null });
    img.write('boot-state.json', { schema: 1, abi: 1, legacy: [], seedCandidate: null, seedRejected: [], crash: null, lastOutcome: null, state: 'running' });
    return { img, cur, prev };
  };
  const snapshot = dir => readdirSync(dir, { recursive: true }).sort().map(n => `${n}:${statSync(join(dir, n)).mtimeMs}`);
  test('status offline: live false, state stopped, writes nothing; missing or invalid selection still exit 0', t => {
    const { img, cur } = volume(t);
    writeFileSync(join(img.c, 'supervisor.lock'), '');
    const before = snapshot(img.c);
    const r = img.run(['status']);
    assert.equal(r.status, 0);
    assert.deepEqual(Object.keys(r.json), ['abi', 'image', 'live', 'state', 'running', 'selection', 'transition', 'lastOutcome',
      'seedRejected', 'legacy', 'crash', 'error']);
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
  test('self-check: ok JSON with the seed trees; a tampered seed exits 4 with the code last', t => {
    const img = image(t);
    const r = img.run(['self-check']);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.json, { status: 'ok', abi: 1, image: { version: SEED, level: 1 },
      seed: { version: SEED, trees: releaseTrees(join(img.bootstrap, 'seed')) } });
    chmodSync(join(img.bootstrap, 'seed/web/index.html'), 0o755);
    const bad = img.run(['self-check']);
    assert.deepEqual([bad.status, bad.last], [4, 'release-tree-mismatch']);
  });
  test('unknown subcommands are execve’d to the target cli.mjs with argv untouched; exit code passes through', async t => {
    const { img, cur, prev } = volume(t);
    const r = img.run(['aihub', 'start', '--x'], { env: { FAKE_CLI_EXIT: '7' } });
    assert.deepEqual([r.status, r.stdout], [7, 'fake-cli\n']);
    let call = jsonl(img.file('cli.jsonl')).at(-1);
    const dir = join(img.c, 'releases', cur.id);
    assert.deepEqual(call.argv, [process.execPath, join(dir, 'station/launcher/cli.mjs'), 'aihub', 'start', '--x']);
    assert.deepEqual([call.cwd, call.env.PF_BOOT_MODE, call.env.PF_BOOT_RELEASE, call.env.PF_BOOT_FOSTER, call.env.PF_BOOT_FD],
      [dir, 'cli', cur.id, '0', undefined]);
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
    // A target failing light verification falls back to the seed launcher; no selection → the seed itself.
    writeFileSync(join(img.c, 'releases', prev.id, '.release.json'), '{}');
    img.run(['check']);
    call = jsonl(img.file('cli.jsonl')).at(-1);
    assert.deepEqual([call.argv[1], call.env.PF_BOOT_FOSTER, call.env.PF_BOOT_RELEASE, call.cwd],
      [join(img.bootstrap, 'seed/station/launcher/cli.mjs'), '1', prev.id, join(img.c, 'releases', prev.id)]);
    unlinkSync(join(img.c, 'selection.json'));
    img.run(['check']);
    call = jsonl(img.file('cli.jsonl')).at(-1);
    assert.deepEqual([call.env.PF_BOOT_RELEASE, call.env.PF_BOOT_RELEASE_DIR, call.env.PF_BOOT_VERSION], ['', join(img.bootstrap, 'seed'), SEED]);
  });
  test('run-pf execs the target bin/pf without PF_STATION_PASSWORD', t => {
    const { img } = volume(t);
    const r = img.run(['run-pf', '--json', 'version']);
    assert.deepEqual([r.status, r.stdout], [0, 'fake-pf --json version password=unset\n']);
  });
  // Only root can switch to another user (the image runs the tests as `node` too, MIMG).
  test('root with PF_STATION_USER=UID:GID becomes that user before forwarding', { skip: process.getuid() !== 0 && 'needs root' }, t => {
    const { img } = volume(t);
    chmodSync(img.root, 0o755);
    spawnSync('chmod', ['-R', 'a+rX', img.bootstrap]);
    spawnSync('chown', ['-R', '12345:12345', img.state, img.fake]);
    const r = img.run(['check'], { env: { PF_STATION_USER: '12345:12345' } });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(jsonl(img.file('cli.jsonl')).at(-1).uid, 12345);
  });
  test('offline revert: settle runs to completion, pointer flips, output JSON, state stopped', t => {
    const { img, cur, prev } = volume(t);
    const r = img.run(['revert', '--expect-current', cur.id, '--to', prev.id]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.json, { status: 'reverted', mode: 'offline', reason: null, current: prev });
    const [settle] = jsonl(img.file('settle.jsonl'));
    const dir = join(img.c, 'releases', prev.id);
    assert.deepEqual([settle.argv[1], settle.cwd, settle.fd0, settle.pgid, settle.env.PF_BOOT_MODE, settle.env.PF_BOOT_FD],
      [join(dir, 'station/launcher/settle.mjs'), dir, '/dev/null', settle.pid, 'settle', undefined]);
    assert.doesNotMatch(String(settle.fd3), /^socket:/, 'settle has no fd 3 channel');
    assert.deepEqual(img.read('selection.json'), { current: prev, previous: null, pending: null });
    assert.equal(img.exists('transition.json'), false);
    const state = img.read('boot-state.json');
    assert.deepEqual([state.state, state.lastOutcome.outcome, state.lastOutcome.kind], ['stopped', 'reverted', 'revert']);
    assert.deepEqual(state.seedRejected, [], 'the seed is older than the revert target');
  });
  test('offline revert below the seed version rejects the seed for this image', t => {
    const img = image(t);
    const cur = img.release(SEED);
    const prev = img.release(V(25));
    img.write('selection.json', { current: cur, previous: prev, pending: null });
    const r = img.run(['revert', '--expect-current', cur.id, '--to', prev.id]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(img.read('boot-state.json').seedRejected, [SEED]);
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
    img.unlock();
    img.unlock = null;
    const offline = img.run(args);
    assert.deepEqual(Object.keys(online.json), Object.keys(offline.json));
    assert.deepEqual({ ...online.json, mode: 'offline' }, offline.json);
  });
});

describe('§I1.19 logging, §I1.21 write order', concurrent, () => {
  const codes = new Set(['boot-start', 'image-invalid', 'seed-invalid', 'lock-not-held', 'seed-install', 'legacy-adopted', 'release-adopted',
    'release-verified', 'release-rejected', 'boot-state-invalid', 'selection-invalid', 'transition-stale', 'pending-cleared', 'prune',
    'start', 'ready', 'line-invalid', 'exit', 'stop', 'switch', 'trial-commit', 'trial-rollback', 'transition-rejected', 'crash',
    'fallback', 'hold', 'seed-offer', 'seed-rejected', 'state-write-failed', 'revert-offline', 'settle-exit', 'shutdown',
    'stage0-internal', 'reason']);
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
    const trace = img.file('trace');
    const h = img.boot({ env: { PF_BOOT_TEST_TRACE: trace } });
    await h.until('ready');
    const text = readFileSync(trace, 'utf8');
    const i = text.indexOf(`fsync ${join(img.c, 'releases')}\n`);
    assert.ok(i > 0 && i < text.indexOf('step 3 after selection') && text.indexOf('step 3 after selection') < text.indexOf('after boot-state'), text);
  });
});

describe('附录 A5–A7 (MS1 P1–P3, clarifications of the current behaviour)', concurrent, () => {
  test('A5: PF_BOOT_TEST_SCALE never reaches stage 1, resident or forwarded (inherited PF_BOOT_* are dropped)', async t => {
    const img = image(t);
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
