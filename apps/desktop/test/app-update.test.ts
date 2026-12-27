// carries: apps/desktop/src/main/app-update.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { APP_UPDATE_PERIOD_MS, APP_UPDATE_RETRY_MS, createAppUpdate, watchAppUpdate } from '../src/main/app-update.ts';
import type { AppUpdateHost } from '../src/main/app-update.ts';
import { macPayload, testChannel } from './fixtures/channel-keys.ts';

const settle = () => new Promise<void>(resolve => setImmediate(resolve));

type Envelope = ReturnType<typeof testChannel>['envelope'];

/** An app that answers the dialog with `later` and whose check ends there; `over` is what a test looks at. */
const appHost = (over: Partial<AppUpdateHost>): AppUpdateHost => ({
  fetch: async () => ({ status: 404, body: Buffer.alloc(0) }), ask: async () => false, notice() {}, show() {}, async prepare() {},
  pause: async () => true, async discard() {}, quit() {}, hostOffer: async () => undefined, changed() {}, ...over,
});

function fixture(options: { release?: string; live?: (envelope: Envelope) => Buffer | number; hostOffer?: string } & Omit<Partial<AppUpdateHost>, 'hostOffer'> = {}) {
  const { release: current, live: answer, hostOffer, ...over } = options;
  const { channel, envelope } = testChannel();
  const calls: unknown[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let hold = false;
  const live = answer ? answer(envelope) : envelope(macPayload('0.3.0-rc.6'));
  const update = createAppUpdate('release' in options ? current : '0.3.0-rc.5', appHost({
    async fetch(url) {
      calls.push(['fetch', url]);
      if (hold) await gate;
      return typeof live === 'number' ? { status: live, body: Buffer.alloc(0) } : { status: 200, body: live };
    },
    async ask(offer) { calls.push(['ask', offer]); return false; },
    notice(message) { calls.push(['notice', message]); },
    show(view) { calls.push(['show', view]); },
    async prepare(download) { calls.push(['prepare', download]); },
    async pause() { calls.push(['pause']); return true; },
    async discard() { calls.push(['discard']); },
    quit() { calls.push(['quit']); },
    async hostOffer() { return hostOffer; },
    changed() { calls.push('changed'); },
    ...over,
  }), () => [channel]);
  return { update, calls, hold: () => { hold = true; }, release: () => release() };
}
/** What follows the dialog. */
const after = (calls: unknown[]) => calls.filter(call => Array.isArray(call) && !['fetch', 'ask'].includes(call[0] as string));

test('a newer mac app on the channel is offered with its version, and 稍后 downloads nothing', async () => {
  const { update, calls } = fixture();
  assert.equal(update.available, true);
  await update.check();
  assert.deepEqual(calls.filter(call => call !== 'changed'), [
    ['fetch', 'https://dl.example.test/channels/rc/mac/manifest.json'],
    ['ask', { version: '0.3.0-rc.6', current: '0.3.0-rc.5' }],
  ]);
});

test('the host stops taking work only after the new app is ready', async () => {
  const ready = Promise.withResolvers<void>();
  const f = fixture({ ask: async () => true, async prepare(download, _signal, show) { f.calls.push(['prepare', download.url]); show('preparing'); await ready.promise; } });
  const checked = f.update.check();
  await settle(); await settle();
  assert.deepEqual([f.update.busy, f.update.updating], [true, true]);
  const url = 'https://dl.example.test/channels/rc/mac/Polyforge-0.3.0-rc.6-arm64.zip';
  assert.deepEqual(after(f.calls), [['prepare', url], ['show', 'preparing']]);
  ready.resolve();
  await checked;
  assert.deepEqual(after(f.calls), [['prepare', url], ['show', 'preparing'], ['show', undefined], ['pause'], ['quit']]);
  assert.deepEqual([f.update.busy, f.update.updating], [false, false]);

  // The user would not have the host's steps cut off: the app stays, and so does nothing of the new one.
  const kept = fixture({ ask: async () => true, async pause() { return false; } });
  await kept.update.check();
  assert.deepEqual(after(kept.calls).map(call => (call as unknown[])[0]), ['prepare', 'show', 'discard']);

  // The user quits while the host's steps are waited for: the app does not come back as the new one.
  const quitting: ReturnType<typeof fixture> = fixture({ ask: async () => true, async pause() { quitting.update.cancel(); return true; } });
  await quitting.update.check();
  assert.deepEqual(after(quitting.calls).map(call => (call as unknown[])[0]), ['prepare', 'show', 'discard']);
});

test('the package is the manifest\'s DMG', async () => {
  const dmg = { file: 'Polyforge-0.3.0-rc.6-arm64.dmg', size: 1, sha256: 'd'.repeat(64) };
  for (const [payload, download] of [
    [{ dmg }, { url: `https://dl.example.test/channels/rc/mac/${dmg.file}`, sha256: dmg.sha256 }],
    // A development build's one file is its DMG.
    [{ file: 'Polyforge-dev-arm64.dmg' }, { url: 'https://dl.example.test/channels/rc/mac/Polyforge-dev-arm64.dmg', sha256: 'a'.repeat(64) }],
  ] as const) {
    const { update, calls } = fixture({ ask: async () => true, live: envelope => envelope(macPayload('0.3.0-rc.6', payload)) });
    await update.check();
    assert.deepEqual(after(calls)[0], ['prepare', download]);
  }
});

test('an update that fails says why and what still works; one cancelled just stops', async () => {
  const failed = fixture({ ask: async () => true, async prepare() { throw new Error('应用安装包校验失败，已拒绝更新。'); } });
  await failed.update.check();
  assert.deepEqual(after(failed.calls), [['show', undefined],
    ['notice', '应用安装包校验失败，已拒绝更新。\n现在的版本还能用，也可以到 polyforge.silgrid.ai 重新安装。']]);

  const f = fixture({ ask: async () => true, prepare: (_download, signal, show) => new Promise((_resolve, reject) => {
    show({ received: 45, total: 100 });
    signal.addEventListener('abort', () => reject(signal.reason));
  }) });
  const checked = f.update.check();
  await settle(); await settle();
  f.update.cancel();
  await checked;
  assert.deepEqual(after(f.calls), [['show', { received: 45, total: 100 }], ['show', undefined]]);
  assert.equal(f.update.busy, false);
});

test('the same or an older version names the Mac app as up to date, and the local host only when it is not', async () => {
  for (const version of ['0.3.0-rc.5', '0.3.0-rc.2']) {
    const { update, calls } = fixture({ live: envelope => envelope(macPayload(version)) });
    await update.check();
    assert.deepEqual(calls.filter(call => Array.isArray(call) && call[0] !== 'fetch'), [['notice', 'Mac 应用已是最新版本（0.3.0-rc.5）。']], version);
  }
  const { update, calls } = fixture({ live: envelope => envelope(macPayload('0.3.0-rc.5')), hostOffer: '0.3.0-rc.6' });
  await update.check();
  assert.deepEqual(calls.filter(call => Array.isArray(call) && call[0] === 'notice'), [['notice',
    'Mac 应用已是最新版本（0.3.0-rc.5）。\n本机主机还可以更新到 0.3.0-rc.6：在它的页面左下角，或菜单栏图标里点更新。']]);
});

test('versions order as releases do: X.dev.N before X, the bridge rc.3.1 between rc.3 and rc.4; only a newer one is offered', async () => {
  for (const [current, live, offered] of [
    ['0.3.0-rc.4', '0.3.0-rc.4.dev.1', false], ['0.3.0-rc.4.dev.1', '0.3.0-rc.4', true], ['0.3.0-rc.4', '0.3.0-rc.5.dev.1', true],
    ['0.3.0-rc.3', '0.3.0-rc.3.1', true], ['0.3.0-rc.3.1', '0.3.0-rc.4', true], ['0.3.0-rc.5.dev.2', '0.3.0-rc.4', false],
    ['0.3.0-rc.4', '0.3.0', true], ['0.3.0', '0.3.0-rc.9', false],
  ] as const) {
    const { update } = fixture({ release: current, live: envelope => envelope(macPayload(live)) });
    assert.equal((await update.check()).status, offered ? 'offered' : 'latest', `${current} → ${live}`);
  }
});

test('a non-development app reads the chosen channel and every steadier one, never the dev channel', async () => {
  const keys = testChannel();
  const at = (name: string) => ({ ...keys.channel, name, root: `/channels/${name}` });
  const run = async (live: Record<string, string | number>, current = '0.3.0-rc.4') => {
    const calls: unknown[] = [];
    const asked: string[] = [];
    const update = createAppUpdate(current, appHost({
      async fetch(url) {
        asked.push(url);
        const name = /channels\/([a-z]+)\//.exec(url)![1];
        const found = live[name];
        if (found === undefined) return { status: 404, body: Buffer.alloc(0) };
        if (typeof found === 'number') return { status: found, body: Buffer.alloc(0) };
        const [version, arch = 'arm64'] = found.split(' ');
        return { status: 200, body: keys.envelope(macPayload(version, { channel: name, arch })) };
      },
      ask: async () => true, async prepare({ url }) { calls.push(url); },
    }), () => ['dev', 'rc', 'release'].map(at));
    return { result: await update.check(), calls, asked };
  };
  // The steadier release is newer than rc: it is the offer.
  let { result, calls, asked } = await run({ dev: '0.3.0-dev.20261217.2', rc: '0.3.0-rc.4', release: '0.3.0' });
  assert.deepEqual(result, { status: 'offered', current: '0.3.0-rc.4', version: '0.3.0' });
  assert.match(String(calls[0]), /\/channels\/release\/mac\//);
  assert.deepEqual(asked, ['https://dl.example.test/channels/rc/mac/manifest.json', 'https://dl.example.test/channels/release/mac/manifest.json']);
  // An unreadable dev channel does not affect a non-development app.
  ({ result, asked } = await run({ dev: 503, rc: '0.3.0-rc.5' }));
  assert.equal(result.status, 'offered');
  assert.ok(!asked.some(url => url.includes('/channels/dev/')));
  // A channel with no mac app is passed over; one that cannot be read fails the check (no half answer).
  assert.equal((await run({ release: '0.3.0-rc.4' }, '0.3.0-rc.3')).result.status, 'offered');
  assert.equal((await run({ rc: 503, release: '0.3.0-rc.4' }, '0.3.0-rc.3')).result.status, 'failed');
  // A tie goes to the chosen channel, the first one read.
  ({ calls } = await run({ rc: '0.3.0-rc.4', release: '0.3.0-rc.4' }, '0.3.0-rc.3'));
  assert.match(String(calls[0]), /\/channels\/rc\/mac\//);
  // A mac app for another architecture is passed over like a missing one, even when it is newer.
  ({ result, calls } = await run({ rc: '0.3.0-rc.5 x64', release: '0.3.0-rc.4' }, '0.3.0-rc.3'));
  assert.deepEqual(result, { status: 'offered', current: '0.3.0-rc.3', version: '0.3.0-rc.4' });
  assert.match(String(calls[0]), /\/channels\/release\/mac\//);
});

test('a development app reads only the dev channel and downloads from it', async () => {
  const keys = testChannel();
  const at = (name: string) => ({ ...keys.channel, name, root: `/channels/${name}` });
  const calls: unknown[] = [];
  const asked: string[] = [];
  const update = createAppUpdate('0.3.0-dev.20261216.1', appHost({
    async fetch(url) {
      asked.push(url);
      if (!url.includes('/channels/dev/')) return { status: 500, body: Buffer.alloc(0) };
      return { status: 200, body: keys.envelope(macPayload('0.3.0-dev.20261217.2', { channel: 'dev' })) };
    },
    ask: async () => true, async prepare({ url }) { calls.push(url); },
  }), () => ['release', 'rc', 'dev'].map(at));
  assert.deepEqual(await update.check(), { status: 'offered', current: '0.3.0-dev.20261216.1', version: '0.3.0-dev.20261217.2' });
  assert.deepEqual(asked, ['https://dl.example.test/channels/dev/mac/manifest.json']);
  assert.match(String(calls[0]), /\/channels\/dev\/mac\//);
  assert.equal(await update.peek(), '0.3.0-dev.20261217.2');
});

test('the channel is read at each check: a switch applies to the next one', async () => {
  const keys = testChannel();
  let channel = keys.channel;
  const asked: string[] = [];
  const update = createAppUpdate('0.3.0-rc.4', appHost({
    async fetch(url) { asked.push(url); return { status: 404, body: Buffer.alloc(0) }; },
  }), () => [channel]);
  await update.peek();
  channel = { ...keys.channel, name: 'release', root: '/channels/release' };
  await update.peek();
  assert.deepEqual(asked, ['https://dl.example.test/channels/rc/mac/manifest.json', 'https://dl.example.test/channels/release/mac/manifest.json']);
});

test('an envelope that does not verify, is missing, or the channel unreachable: a failure notice, no offer', async () => {
  const other = testChannel();
  for (const live of [other.envelope(macPayload('0.3.0-rc.99')), 404, 500, Buffer.from('{')]) {
    const { update, calls } = fixture({ live: () => live });
    await update.check();
    assert.ok(!calls.some(call => Array.isArray(call) && call[0] === 'ask'), String(live));
    assert.deepEqual(calls.filter(call => Array.isArray(call) && call[0] === 'notice'),
      [['notice', '无法检查 Polyforge 更新。请检查网络后重试。']], String(live));
  }
});

test('a mac app for another architecture is not offered', async () => {
  const { update, calls } = fixture({ live: envelope => envelope(macPayload('0.3.0-rc.7', { arch: 'x64' })) });
  await update.check();
  assert.ok(!calls.some(call => Array.isArray(call) && call[0] === 'ask'));
  assert.deepEqual(calls.filter(call => call !== 'changed').at(-1), ['notice', '无法检查 Polyforge 更新。请检查网络后重试。']);
});

test('one check at a time; busy while it runs', async () => {
  const { update, calls, hold, release } = fixture();
  hold();
  const first = update.check();
  await settle();
  assert.equal(update.busy, true);
  await update.check();
  assert.equal(calls.filter(call => Array.isArray(call) && call[0] === 'fetch').length, 1);
  release();
  await first;
  assert.equal(update.busy, false);
});

test('no release (a package without the local host): no check at all', async () => {
  const { update, calls } = fixture({ release: undefined });
  assert.equal(update.available, false);
  await update.check();
  assert.deepEqual(calls, []);
});

test('the check answers its outcome (Settings → 主机 →「镜像版本」 shows it) after the same dialogs as the menu', async () => {
  assert.deepEqual(await fixture().update.check(), { status: 'offered', current: '0.3.0-rc.5', version: '0.3.0-rc.6' });
  assert.deepEqual(await fixture({ live: envelope => envelope(macPayload('0.3.0-rc.5')) }).update.check(),
    { status: 'latest', current: '0.3.0-rc.5' });
  assert.deepEqual(await fixture({ live: () => 500 }).update.check(), { status: 'failed' });
  assert.deepEqual(await fixture({ release: undefined }).update.check(), { status: 'unavailable' });
  const { update, hold, release } = fixture();
  hold();
  const first = update.check();
  await settle();
  assert.deepEqual(await update.check(), { status: 'busy' });
  release();
  await first;
});

// The newer-version mark: peek() is the check without any dialog, for the background watch.
test('peek finds a newer app without a dialog or notice, says null when none, and undefined when it cannot tell', { timeout: 10_000 }, async () => {
  const newer = fixture();
  assert.equal(await newer.update.peek(), '0.3.0-rc.6');
  assert.deepEqual(newer.calls, [['fetch', 'https://dl.example.test/channels/rc/mac/manifest.json']]);
  const same = fixture({ release: '0.3.0-rc.6' });
  assert.equal(await same.update.peek(), null);
  const down = fixture({ live: () => 503 });
  assert.equal(await down.update.peek(), undefined);
  assert.ok(!down.calls.some(call => Array.isArray(call) && ['ask', 'notice'].includes(call[0] as string)));
  const none = fixture({ release: undefined });
  assert.equal(await none.update.peek(), undefined);
  assert.deepEqual(none.calls, []);
});

/** A fake clock for watchAppUpdate: the pending timers, run by hand. */
function clock() {
  let now = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  let next = 0;
  return {
    timers: {
      setTimeout: (run: () => void, ms: number) => { timers.set(++next, { at: now + ms, run }); return next; },
      clearTimeout: (id: number) => { timers.delete(id); },
    },
    pending: () => [...timers.values()].map(timer => timer.at - now),
    async advance(ms: number) {
      now += ms;
      for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.run(); }
      await settle();
      await settle();
    },
  };
}

test('the watch checks once a minute after start, then every 6 hours, a failure again after 30 minutes; it tells each change', { timeout: 10_000 }, async () => {
  const answers: (string | null | undefined)[] = ['0.3.0-dev.27', '0.3.0-dev.27', undefined, null];
  const published: (string | null)[] = [];
  const time = clock();
  const watch = watchAppUpdate(async () => answers.shift(), version => published.push(version), time.timers);
  assert.equal(watch.version, null);
  assert.deepEqual(time.pending(), [60_000]);
  await time.advance(60_000);
  assert.equal(watch.version, '0.3.0-dev.27');
  assert.deepEqual(published, ['0.3.0-dev.27']);
  assert.deepEqual(time.pending(), [APP_UPDATE_PERIOD_MS]);
  // The same answer is no change.
  await time.advance(APP_UPDATE_PERIOD_MS);
  assert.deepEqual(published, ['0.3.0-dev.27']);
  // It cannot tell (offline): no mark, and again sooner.
  await time.advance(APP_UPDATE_PERIOD_MS);
  assert.equal(watch.version, null);
  assert.deepEqual(published, ['0.3.0-dev.27', null]);
  assert.deepEqual(time.pending(), [APP_UPDATE_RETRY_MS]);
  // The menu's own check answers too (set), and the watch keeps its one timer.
  watch.set('0.3.0-dev.28');
  assert.deepEqual(published, ['0.3.0-dev.27', null, '0.3.0-dev.28']);
  await time.advance(APP_UPDATE_RETRY_MS);
  assert.equal(watch.version, null);
  assert.deepEqual(time.pending(), [APP_UPDATE_PERIOD_MS]);
  watch.stop();
  assert.deepEqual(time.pending(), []);
});
