import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AutoUpdater } from 'electron';
import { clientUpdateConfig } from '../src/main/client-update-config.mjs';
import { createClientUpdater } from '../src/main/client-updater.ts';

const feedUrl = 'https://updates.example.com/mac-arm64/releases.json';
const settle = async () => new Promise<void>(resolve => setImmediate(resolve));

function fixture(t: { after(fn: () => void): void }, config: unknown = { feedUrl }, supported = true) {
  const resources = mkdtempSync(join(tmpdir(), 'polyforge-client-update-'));
  t.after(() => rmSync(resources, { recursive: true, force: true }));
  if (config !== null) writeFileSync(join(resources, 'client-update.json'), JSON.stringify(config));
  const native = new EventEmitter();
  const calls: unknown[] = [];
  const notices: string[] = [];
  const updater = Object.assign(native, {
    setFeedURL(options: unknown) { calls.push(options); },
    checkForUpdates() { calls.push('check'); },
    quitAndInstall() { calls.push('install'); },
  });
  let accept = false;
  let failCleanup = false;
  const controller = createClientUpdater(updater as unknown as AutoUpdater, resources, supported, {
    notice(message) { notices.push(message); },
    async confirmInstall(version) { calls.push(['confirm', version]); return accept; },
    async prepareRestart() { calls.push('cleanup'); if (failCleanup) throw new Error('cleanup failure'); },
    installFailed() { calls.push('reset'); },
    changed() {},
  });
  return { native, controller, calls, notices, accept: () => { accept = true; }, failCleanup: () => { failCleanup = true; } };
}

test('the Mac client update channel is a packaged HTTPS releases.json URL', () => {
  assert.deepEqual(clientUpdateConfig({ feedUrl }), { feedUrl });
  for (const invalid of [null, { feedUrl, key: 'extra' }, { feedUrl: feedUrl.replace('https:', 'http:') },
    { feedUrl: `${feedUrl}?release=next` }, { feedUrl: feedUrl.replace('https://', 'https://user:pass@') }]) {
    assert.throws(() => clientUpdateConfig(invalid));
  }
});

test('missing or invalid configuration and unsupported clients have no update channel', t => {
  for (const f of [fixture(t, null), fixture(t, { feedUrl: 'http://example.com/releases.json' }), fixture(t, { feedUrl }, false)]) {
    assert.equal(f.controller.available, false);
    f.controller.check();
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.notices, []);
  }
});

test('one native check is in flight, and a deferred install reuses the download', async t => {
  const f = fixture(t);
  assert.equal(f.controller.available, true);
  f.controller.check();
  f.controller.check();
  assert.equal(f.controller.busy, true);
  assert.deepEqual(f.calls, [{ url: feedUrl, serverType: 'json' }, 'check']);
  f.native.emit('update-downloaded', {}, '', '0.3.1');
  await settle();
  assert.equal(f.controller.ready, true);
  f.accept();
  f.controller.check();
  await settle();
  assert.equal(f.controller.installing, true);
  assert.deepEqual(f.calls, [{ url: feedUrl, serverType: 'json' }, 'check', ['confirm', '0.3.1'], ['confirm', '0.3.1'], 'cleanup', 'install']);
});

test('failed workstation cleanup keeps the native installer from quitting the client', async t => {
  const f = fixture(t);
  f.accept();
  f.failCleanup();
  f.controller.check();
  f.native.emit('update-downloaded', {}, '', '0.3.1');
  await settle();
  assert.equal(f.controller.busy, false);
  assert.equal(f.calls.includes('install'), false);
  assert.deepEqual(f.calls.slice(-2), ['cleanup', 'reset']);
  assert.match(f.notices[0], /无法完成客户端更新/);
});

test('a check from the workstation page reports in the snapshot and waits for install', async t => {
  const f = fixture(t);
  assert.deepEqual(f.controller.snapshot, { available: true, phase: 'idle' });
  f.controller.check({ quiet: true });
  assert.equal(f.controller.snapshot.phase, 'checking');
  f.native.emit('update-not-available');
  assert.deepEqual(f.controller.snapshot, { available: true, phase: 'idle', result: 'current' });

  f.controller.check({ quiet: true });
  f.native.emit('update-downloaded', {}, '', '0.3.1');
  await settle();
  assert.deepEqual(f.controller.snapshot, { available: true, phase: 'ready', latest: '0.3.1' });
  f.controller.check({ quiet: true });
  await settle();
  assert.deepEqual(f.calls.filter(call => Array.isArray(call)), []);
  f.accept();
  f.controller.install();
  await settle();
  assert.equal(f.controller.installing, true);
  assert.deepEqual(f.calls.slice(-3), [['confirm', '0.3.1'], 'cleanup', 'install']);
  assert.deepEqual(f.notices, []);
});

test('a quiet check failure stays in the snapshot, a failed install still notifies', async t => {
  const f = fixture(t);
  f.controller.check({ quiet: true });
  f.native.emit('error', new Error('offline'));
  assert.deepEqual(f.controller.snapshot, { available: true, phase: 'idle', result: 'failed' });
  assert.deepEqual(f.notices, []);

  f.controller.check({ quiet: true });
  f.native.emit('update-downloaded', {}, '', '0.3.1');
  f.accept();
  f.failCleanup();
  f.controller.install();
  await settle();
  assert.deepEqual(f.controller.snapshot, { available: true, phase: 'idle', result: 'failed' });
  assert.match(f.notices[0], /无法完成客户端更新/);
});

test('without a feed the snapshot reports updates as unavailable', t => {
  const f = fixture(t, null);
  f.controller.check({ quiet: true });
  f.controller.install();
  assert.deepEqual(f.controller.snapshot, { available: false, phase: 'idle' });
  assert.deepEqual(f.calls, []);
});
