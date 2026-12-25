// carries: apps/desktop/src/main/app-update.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { APP_UPDATE_PERIOD_MS, APP_UPDATE_RETRY_MS, createAppUpdate, installCommand, installScript, watchAppUpdate } from '../src/main/app-update.ts';
import type { AppUpdateChoice } from '../src/main/app-update.ts';
import { macPayload, testChannel } from './fixtures/channel-keys.ts';

const settle = () => new Promise<void>(resolve => setImmediate(resolve));

type Envelope = ReturnType<typeof testChannel>['envelope'];

function fixture(options: { release?: string; live?: (envelope: Envelope) => Buffer | number; choice?: AppUpdateChoice; appDir?: string; hostOffer?: string } = {}) {
  const { channel, envelope } = testChannel();
  const calls: unknown[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let hold = false;
  const live = options.live ? options.live(envelope) : envelope(macPayload('0.3.0-rc.6'));
  const update = createAppUpdate('release' in options ? options.release : '0.3.0-rc.5', options.appDir ?? '/Applications', {
    async fetch(url) {
      calls.push(['fetch', url]);
      if (hold) await gate;
      return typeof live === 'number' ? { status: live, body: Buffer.alloc(0) } : { status: 200, body: live };
    },
    async ask(offer) { calls.push(['ask', offer]); return options.choice ?? 'later'; },
    notice(message) { calls.push(['notice', message]); },
    async hostOffer() { return options.hostOffer; },
    copy(text) { calls.push(['copy', text]); },
    openExternal(url) { calls.push(['open', url]); },
    async runInstall(script) { calls.push(['install', script]); },
    changed() { calls.push('changed'); },
  }, () => [channel]);
  return { update, calls, hold: () => { hold = true; }, release: () => release() };
}

test('a newer mac app on the channel is offered with the version, its install command and the home page', async () => {
  const { update, calls } = fixture();
  assert.equal(update.available, true);
  await update.check();
  assert.deepEqual(calls.filter(call => call !== 'changed'), [
    ['fetch', 'https://dl.example.test/channels/rc/mac/manifest.json'],
    ['ask', { version: '0.3.0-rc.6', current: '0.3.0-rc.5', home: 'https://www.example.test',
      command: 'curl -fsSL https://www.example.test/install-mac-rc.sh | sh' }],
  ]);
});

test('the choices: run the installer in Terminal, copy its command, open the home page, or later', async () => {
  for (const [choice, expected] of [
    ['install', ['install', installScript('curl -fsSL https://www.example.test/install-mac-rc.sh | sh')]],
    ['copy', ['copy', 'curl -fsSL https://www.example.test/install-mac-rc.sh | sh']],
    ['home', ['open', 'https://www.example.test']],
  ] as const) {
    const { update, calls } = fixture({ choice });
    await update.check();
    assert.deepEqual(calls.filter(call => call !== 'changed').at(-1), expected, choice);
  }
  const { update, calls } = fixture({ choice: 'later' });
  await update.check();
  assert.ok(!calls.some(call => Array.isArray(call) && ['install', 'copy', 'open', 'notice'].includes(call[0] as string)));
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
    const update = createAppUpdate(current, '/Applications', {
      async fetch(url) {
        asked.push(url);
        const name = /channels\/([a-z]+)\//.exec(url)![1];
        const found = live[name];
        if (found === undefined) return { status: 404, body: Buffer.alloc(0) };
        if (typeof found === 'number') return { status: found, body: Buffer.alloc(0) };
        const [version, arch = 'arm64'] = found.split(' ');
        return { status: 200, body: keys.envelope(macPayload(version, { channel: name, arch })) };
      },
      async ask(offer) { calls.push(offer); return 'later'; }, notice(message) { calls.push(message); }, copy() {}, openExternal() {},
      async runInstall() {}, async hostOffer() { return undefined; }, changed() {},
    }, () => ['dev', 'rc', 'release'].map(at));
    return { result: await update.check(), calls, asked };
  };
  // The steadier release is newer than rc: it is the offer.
  let { result, calls, asked } = await run({ dev: '0.3.0-dev.20261217.2', rc: '0.3.0-rc.4', release: '0.3.0' });
  assert.deepEqual(result, { status: 'offered', current: '0.3.0-rc.4', version: '0.3.0' });
  assert.equal((calls[0] as { command: string }).command, 'curl -fsSL https://www.example.test/install-mac-release.sh | sh');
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
  assert.equal((calls[0] as { command: string }).command, 'curl -fsSL https://www.example.test/install-mac-rc.sh | sh');
  // A mac app for another architecture is passed over like a missing one, even when it is newer.
  ({ result, calls } = await run({ rc: '0.3.0-rc.5 x64', release: '0.3.0-rc.4' }, '0.3.0-rc.3'));
  assert.deepEqual(result, { status: 'offered', current: '0.3.0-rc.3', version: '0.3.0-rc.4' });
  assert.equal((calls[0] as { command: string }).command, 'curl -fsSL https://www.example.test/install-mac-release.sh | sh');
});

test('a development app reads only the dev channel, whose install command is install-mac-dev.sh', async () => {
  const keys = testChannel();
  const at = (name: string) => ({ ...keys.channel, name, root: `/channels/${name}` });
  const calls: unknown[] = [];
  const asked: string[] = [];
  const update = createAppUpdate('0.3.0-dev.20261216.1', '/Applications', {
    async fetch(url) {
      asked.push(url);
      if (!url.includes('/channels/dev/')) return { status: 500, body: Buffer.alloc(0) };
      return { status: 200, body: keys.envelope(macPayload('0.3.0-dev.20261217.2', { channel: 'dev' })) };
    },
    async ask(offer) { calls.push(offer); return 'later'; }, notice(message) { calls.push(message); }, copy() {}, openExternal() {},
    async runInstall() {}, async hostOffer() { return undefined; }, changed() {},
  }, () => ['release', 'rc', 'dev'].map(at));
  assert.deepEqual(await update.check(), { status: 'offered', current: '0.3.0-dev.20261216.1', version: '0.3.0-dev.20261217.2' });
  assert.deepEqual(asked, ['https://dl.example.test/channels/dev/mac/manifest.json']);
  assert.equal((calls[0] as { command: string }).command, 'curl -fsSL https://www.example.test/install-mac-dev.sh | sh');
  assert.equal(await update.peek(), '0.3.0-dev.20261217.2');
});

test('the channel is read at each check: a switch applies to the next one', async () => {
  const keys = testChannel();
  let channel = keys.channel;
  const asked: string[] = [];
  const update = createAppUpdate('0.3.0-rc.4', '/Applications', {
    async fetch(url) { asked.push(url); return { status: 404, body: Buffer.alloc(0) }; },
    async ask() { return 'later'; }, notice() {}, copy() {}, openExternal() {}, async runInstall() {}, async hostOffer() { return undefined; }, changed() {},
  }, () => [channel]);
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

test('the install command names the app\'s folder when it is not /Applications, quoted for the shell', () => {
  const channel = { home: 'https://polyforge.silgrid.ai', name: 'rc' };
  // Always the channel's own script: the site's install-mac.sh follows whichever channel the page leads with.
  assert.equal(installCommand('/Applications', channel), 'curl -fsSL https://polyforge.silgrid.ai/install-mac-rc.sh | sh');
  assert.equal(installCommand('/Applications', { ...channel, name: 'dev' }), 'curl -fsSL https://polyforge.silgrid.ai/install-mac-dev.sh | sh');
  assert.equal(installCommand('/Applications', { ...channel, name: 'release' }), 'curl -fsSL https://polyforge.silgrid.ai/install-mac-release.sh | sh');
  assert.equal(installCommand("/Users/o'neil/My Apps", channel),
    "curl -fsSL https://polyforge.silgrid.ai/install-mac-rc.sh | PF_APP_DIR='/Users/o'\\''neil/My Apps' sh");
  assert.equal(installScript('X'), "#!/bin/sh\n# Polyforge 新版本安装\nX\nstatus=$?\nprintf '\\n按回车键关闭窗口。'\nread -r _\nexit $status\n");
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
