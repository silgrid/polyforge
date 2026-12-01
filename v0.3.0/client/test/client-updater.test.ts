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

test('missing or invalid configuration and unsupported clients have no update channel, and say so', t => {
  for (const f of [fixture(t, null), fixture(t, { feedUrl: 'http://example.com/releases.json' }), fixture(t, { feedUrl }, false)]) {
    assert.equal(f.controller.available, false);
    f.controller.check();
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.notices, ['此版本未配置自动更新']);
  }
});

test('a check with nothing newer says so natively', t => {
  const f = fixture(t);
  f.controller.check();
  assert.equal(f.controller.busy, true);
  f.native.emit('update-not-available');
  assert.equal(f.controller.busy, false);
  assert.deepEqual(f.notices, ['已是最新版本']);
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
  assert.match(f.notices[0], /无法完成 Polyforge 更新/);
});

test('a failed check says so natively and leaves the next check free', t => {
  const f = fixture(t);
  f.controller.check();
  f.native.emit('error', new Error('offline'));
  assert.equal(f.controller.busy, false);
  assert.match(f.notices[0], /无法完成 Polyforge 更新/);
  f.controller.check();
  assert.deepEqual(f.calls.filter(call => call === 'check'), ['check', 'check']);
});
